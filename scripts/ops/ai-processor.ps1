# AI processor operations on the AWS worker: deploy | status | stop.
# deploy: packages the committed AI runtime sources (git archive of HEAD), builds an image on top of the running
#         collector image (same Node and dependencies), uploads the server config and the API key file
#         (never printed), and starts the "judoju-news-ai" compose project with JUDOJU_AI_EXECUTE=0 unless -Execute.
# status: container health and the service's status.json (counts only, no URLs).
# push-on / push-off (publish stage 2A): the cloud delivery switch is the file $base/push/push.json (the only switch,
#         re-read every service cycle). push-on first checks the intake secret and a real connection (push-drafts --check).
param([Parameter(Mandatory = $true)][ValidateSet('deploy', 'status', 'stop', 'push-on', 'push-off')][string]$Command, [switch]$Execute)
$ErrorActionPreference = 'Stop'
$repo = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$keys = Join-Path $repo '.local-data\collector-cloud\ssh-lightsail'
$server = 'ubuntu@52.79.247.25'; $base = '/home/ubuntu/.local/share/judoju-ai'; $collector = 'judoju-news-html-collector-collector-1'
$ssh = @('-i', "$keys\judoju-collector-ed25519", '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', "UserKnownHostsFile=$keys\known_hosts_lightsail",
  '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10', '-o', 'HostKeyAlgorithms=ssh-ed25519')
function Invoke-Remote([string]$script) {
  $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($script -replace "`r", '')))
  $output = ssh.exe @ssh $server "echo $encoded | base64 -d | bash"
  if ($LASTEXITCODE -ne 0) { $output; throw "Remote step failed (exit $LASTEXITCODE)" }
  return $output
}
$statusScript = @'
c=judoju-news-ai-processor-1
sudo -n docker inspect --format 'extractor running={{.State.Running}} restarts={{.RestartCount}} memory={{.HostConfig.Memory}} network={{.HostConfig.NetworkMode}}' judoju-news-ai-pdf-extractor-1 2>/dev/null || echo 'extractor missing'
sudo -n docker inspect --format 'image={{.Config.Image}} running={{.State.Running}} health={{if .State.Health}}{{.State.Health.Status}}{{end}} restarts={{.RestartCount}}' $c
sudo -n docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' $c | grep -E '^JUDOJU_AI_EXECUTE='
sudo -n docker logs --since 15m $c 2>&1 | grep -oE '"event":"[A-Z_]+"|"state":"[A-Z_]+"|"reason":"[A-Z_]+"' | sort | uniq -c | tr -s ' ' | paste -sd ',' -
sudo -n docker exec $c node -e "const s=JSON.parse(require('node:fs').readFileSync('/ai/status.json','utf8'));console.log(JSON.stringify({at:new Date(s.at).toISOString(),execute:s.execute,jobs:s.jobs,documents:s.documents,drafts:s.drafts,newsSignals:s.newsSignals.links,accessReviewHosts:s.accessReviewHosts.length,modelRuns:s.modelRuns,delivery:s.delivery??null,market:s.sources?.market??null,sectorNews:s.sources?.gnews?{top:(s.sources.gnews.sectorTop24h??[]).length,macro24h:s.sources.gnews.macro24h??0}:null}))"
sudo -n docker exec $c node -e "let p='off';try{const v=JSON.parse(require('node:fs').readFileSync('/run/config/push/push.json','utf8'));p=v.enabled===true?'on':'off'}catch{};console.log('PUSH='+p)" 2>/dev/null || echo PUSH=unknown
'@
if ($Command -eq 'status') { Invoke-Remote $statusScript; return }
if ($Command -eq 'stop') { Invoke-Remote "cd $base/current && sudo -n docker compose stop processor pdf-extractor"; return }
if ($Command -in 'push-on', 'push-off') {
  $push = @'
set -euo pipefail
B=__BASE__; c=judoju-news-ai-processor-1; ON=__ON__
install -d -m 711 "$B/push" "$B/intake"
if [ "$ON" = 1 ]; then
  f="$B/intake/db.json"
  { [ -f "$f" ] && [ ! -L "$f" ] && [ "$(stat -c %a "$f")" = 600 ] && [ "$(stat -c %U "$f")" = ubuntu ]; } || { echo INTAKE_SECRET_NOT_READY; exit 4; }
  [ -f "$B/intake/ca.pem" ] || { echo INTAKE_CA_MISSING; exit 4; }
  sudo -n docker exec $c node --experimental-strip-types workers/ai-processing/runtime/cli.mjs push-drafts --db /ai/processing.sqlite --check | grep -q '"connect":"OK","safe":true,' || { echo INTAKE_CHECK_FAILED; exit 5; }
fi
v=false; [ "$ON" = 1 ] && v=true
printf '{"enabled":%s,"target":"cloud"}' "$v" > "$B/push/push.json.tmp"; chmod 600 "$B/push/push.json.tmp"; mv "$B/push/push.json.tmp" "$B/push/push.json"
cd "$B/current" && sudo -n docker compose restart processor >/dev/null
for i in $(seq 1 24); do sleep 5; h=$(sudo -n docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' $c 2>/dev/null || true); [ "$h" = healthy ] && break; done
sudo -n docker exec $c node -e "let p='off';try{const v=JSON.parse(require('node:fs').readFileSync('/run/config/push/push.json','utf8'));p=v.enabled===true?'on':'off'}catch{};console.log('PUSH='+p)"
'@
  $flag = if ($Command -eq 'push-on') { '1' } else { '0' }
  Invoke-Remote ($push.Replace('__BASE__', $base).Replace('__ON__', $flag))
  Invoke-Remote $statusScript
  return
}

$dirty = git -C $repo status --porcelain -- workers/ai-processing packages/contracts/src workers/collectors/src data/dart-corp-codes.tsv data/real-source-hosts.json data/sector-queries.json data/sector-members.json data/us-sector-members.json data/foreign-terms.json data/overseas-issuers.json data/sec-filers.json data/sec-foreign-filers.json data/federal-register.json data/news-outlets.json data/report-hosts-extra.json data/us-gov-sources.json data/policy-sectors.json data/stock-master.json
if ($dirty) { throw 'AI runtime sources have uncommitted changes; commit first.' }
$config = Join-Path $repo '.local-data\ai\config.json'; $key = Join-Path $repo '.local-data\ai\openai.key'; $dartKey = Join-Path $repo '.local-data\dart\opendart.key'; $gnewsKey = Join-Path $repo '.local-data\gnews\gnews.key'; $finlightKey = Join-Path $repo '.local-data\finlight\finlight.key'; $kisAppkey = Join-Path $repo '.local-data\kis\kis-appkey.key'; $kisAppsecret = Join-Path $repo '.local-data\kis\kis-appsecret.key'
foreach ($file in $config, $key, $dartKey, $gnewsKey, $finlightKey, $kisAppkey, $kisAppsecret) { if (-not (Test-Path $file)) { throw "Missing $file" } }
$commit = (git -C $repo rev-parse --short HEAD).Trim()
$stage = Join-Path $env:TEMP "judoju-ai-$commit"; Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue; New-Item -ItemType Directory $stage | Out-Null
git -C $repo archive --format=tar -o (Join-Path $stage 'runtime.tar') HEAD workers/ai-processing/runtime workers/ai-processing/src workers/collectors/src packages/contracts/src data/dart-corp-codes.tsv data/real-source-hosts.json data/sector-queries.json data/sector-members.json data/us-sector-members.json data/foreign-terms.json data/overseas-issuers.json data/sec-filers.json data/sec-foreign-filers.json data/federal-register.json data/news-outlets.json data/report-hosts-extra.json data/us-gov-sources.json data/policy-sectors.json data/stock-master.json
if ($LASTEXITCODE -ne 0) { throw 'git archive failed' }
# Publish stage 2A: the cloud intake client (node-postgres, pure JavaScript, exact version, no install scripts) is installed
# here and added next to the runtime (workers/ai-processing/node_modules), so the image needs no network or build step.
$pgDir = Join-Path $stage 'pgdeps'; New-Item -ItemType Directory $pgDir | Out-Null
npm install --prefix $pgDir --omit=dev --no-audit --no-fund --ignore-scripts --no-package-lock pg@8.13.1 | Out-Null
if ($LASTEXITCODE -ne 0 -or -not (Test-Path (Join-Path $pgDir 'node_modules\pg\package.json'))) { throw 'pg install failed' }
# Broker report PDFs (docs/report-plan.md R1'): pdf.js, exact version, the registry integrity pinned here, no optional
# native packages, no install scripts; its LICENSE and Korean CMaps must be present.
$pdfjsIntegrity = 'sha512-/Y3fcFrXEAsMjJXeL9J8+ZG9U01LbuWaYypvDW2ycW1jL269L3js3DVBjDJ0Up9Np1uqDXsDrRihHANhZOlwdQ=='
if ((npm view pdfjs-dist@4.10.38 dist.integrity).Trim() -ne $pdfjsIntegrity) { throw 'pdfjs-dist integrity mismatch' }
npm install --prefix $pgDir --omit=dev --omit=optional --no-audit --no-fund --ignore-scripts --no-package-lock pg@8.13.1 pdfjs-dist@4.10.38 | Out-Null
$pdfjs = Join-Path $pgDir 'node_modules\pdfjs-dist'
if ($LASTEXITCODE -ne 0 -or (Get-Content (Join-Path $pdfjs 'package.json') -Raw | ConvertFrom-Json).version -ne '4.10.38' -or -not (Test-Path (Join-Path $pdfjs 'LICENSE')) -or
  -not (Test-Path (Join-Path $pdfjs 'cmaps\Adobe-Korea1-UCS2.bcmap')) -or -not (Test-Path (Join-Path $pdfjs 'legacy\build\pdf.mjs'))) { throw 'pdfjs-dist install failed' }
if (Test-Path (Join-Path $pgDir 'node_modules\@napi-rs')) { throw 'optional native package present' }
# Windows' own bsdtar: a GNU tar earlier on PATH (Git) reads "C:\..." as a remote host.
& (Join-Path $env:SystemRoot 'System32\tar.exe') -C $pgDir -cf (Join-Path $stage 'pg.tar') node_modules
if ($LASTEXITCODE -ne 0) { throw 'pg archive failed' }
$baseImage = (Invoke-Remote "sudo -n docker inspect --format '{{.Config.Image}}' $collector").Trim()
if ($baseImage -notmatch '^judoju-news-html-collector:[A-Za-z0-9._-]+$') { throw "Unexpected collector image: $baseImage" }
@"
FROM $baseImage
LABEL com.judoju.product="judoju-news" com.judoju.component="ai-processor" com.judoju.source-commit="$commit"
USER root
ADD runtime.tar /opt/judoju/
ADD pg.tar /opt/judoju/workers/ai-processing/
RUN install -d -o node -g node /ai /pdfq /pdfq/in /pdfq/out
USER node
CMD ["node", "--experimental-strip-types", "workers/ai-processing/runtime/service.mjs"]
"@ | Set-Content "$stage\Dockerfile" -Encoding ascii
$executeFlag = if ($Execute) { '1' } else { '0' }
@"
name: judoju-news-ai
services:
  processor:
    image: judoju-news-ai-processor:$commit
    init: true
    read_only: true
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    restart: unless-stopped
    environment:
      JUDOJU_AI_EXECUTE: "$executeFlag"
      JUDOJU_AI_CONFIG: /ai-config/config.json
    volumes:
      - ai:/ai
      - collector:/collector
      - $base/config/config.json:/ai-config/config.json:ro
      - $base/secrets/openai.key:/run/secrets/openai.key:ro
      - $base/secrets/opendart.key:/run/secrets/opendart.key:ro
      - $base/secrets/gnews.key:/run/secrets/gnews.key:ro
      - $base/secrets/finlight.key:/run/secrets/finlight.key:ro
      - $base/secrets/kis-appkey.key:/run/secrets/kis-appkey.key:ro
      - $base/secrets/kis-appsecret.key:/run/secrets/kis-appsecret.key:ro
      - $base/secrets/optional:/run/secrets/optional:ro
      - $base/push:/run/config/push:ro
      - $base/intake:/run/secrets/ai-intake:ro
      - $base/market:/run/market:ro
      - pdfq:/pdfq
    tmpfs: [/tmp]
    healthcheck:
      test: ["CMD", "node", "-e", "const t=Number(require('node:fs').readFileSync('/ai/heartbeat','utf8')); if(!t||Date.now()-t>180000)process.exit(1)"]
      interval: 30s
      timeout: 5s
      retries: 4
    stop_grace_period: 30s
  # Broker report PDFs are parsed here only: no network, read-only, its own memory/CPU/process limits (docs/report-plan.md R1').
  pdf-extractor:
    image: judoju-news-ai-processor:$commit
    init: true
    read_only: true
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    restart: unless-stopped
    network_mode: none
    mem_limit: 768m
    memswap_limit: 768m
    pids_limit: 64
    cpus: 1
    environment:
      JUDOJU_PDF_QUEUE: /pdfq
    command: ["node", "workers/ai-processing/runtime/pdf-extractor.mjs"]
    volumes:
      - pdfq:/pdfq
    tmpfs: [/tmp]
volumes:
  pdfq:
    labels:
      com.judoju.product: judoju-news
  ai:
    labels:
      com.judoju.product: judoju-news
  collector:
    external: true
    name: judoju-news-html-collector_candidates
"@ | Set-Content "$stage\compose.yaml" -Encoding ascii
# Sector moves (docs/sector-news-plan.md §3.5): the container user node (1000:1000) reads market/ through the host owner
# ubuntu, so the uid/gid must match; market/ is 0750.
$remote = (ssh.exe @ssh $server "[ `$(id -u ubuntu):`$(id -g ubuntu) = 1000:1000 ] || { echo UBUNTU_UID_GID_NOT_1000; exit 7; }; install -d -m 700 $base $base/secrets $base/config $base/push $base/intake $base/secrets/optional && install -d -m 750 $base/market && mktemp -d $base/release-$commit.XXXXXXXX").Trim()
if ($remote -notmatch "^$([regex]::Escape($base))/release-$commit\.[A-Za-z0-9]{8}$") { throw "Unexpected remote dir: $remote" }
scp.exe @ssh "$stage\runtime.tar" "$stage\pg.tar" "$stage\Dockerfile" "$stage\compose.yaml" "${server}:$remote/"
if ($LASTEXITCODE -ne 0) { throw 'Upload failed' }
# Config and keys go into the private release folder (0700, mktemp) first and are installed only after the new image has
# passed its checks (full review 2026-11-29): a failed build never leaves the running service on new settings, and no
# live file is ever partly written. Keys are copied as files and never printed.
try {
scp.exe @ssh $config "${server}:$remote/config.json"; if ($LASTEXITCODE -ne 0) { throw 'Config upload failed' }
scp.exe @ssh $key "${server}:$remote/openai.key"; if ($LASTEXITCODE -ne 0) { throw 'Key upload failed' }
scp.exe @ssh $dartKey "${server}:$remote/opendart.key"; if ($LASTEXITCODE -ne 0) { throw 'DART key upload failed' }
scp.exe @ssh $gnewsKey "${server}:$remote/gnews.key"; if ($LASTEXITCODE -ne 0) { throw 'GNews key upload failed' }
scp.exe @ssh $finlightKey "${server}:$remote/finlight.key"; if ($LASTEXITCODE -ne 0) { throw 'Finlight key upload failed' }
# KIS key and secret go into the private release folder (0700, mktemp) first; the deploy step installs them 0600 and
# moves them into place atomically, so the live files are never partly written or readable by others.
scp.exe @ssh $kisAppkey "${server}:$remote/kis-appkey.key"; if ($LASTEXITCODE -ne 0) { throw 'KIS key upload failed' }
scp.exe @ssh $kisAppsecret "${server}:$remote/kis-appsecret.key"; if ($LASTEXITCODE -ne 0) { throw 'KIS secret upload failed' }
# Optional Google (Serper) key: only when the owner saved one locally; it goes the same private way into secrets/optional.
$serperKey = Join-Path $repo '.local-data\serper\serper.key'
if (Test-Path $serperKey) { scp.exe @ssh $serperKey "${server}:$remote/serper.key"; if ($LASTEXITCODE -ne 0) { throw 'Serper key upload failed' } }
# SEC contact address (docs/sec-edgar-plan.md §3; owner 2026-11-30): the same private way into secrets/optional.
$secContact = Join-Path $repo '.local-data\sec\sec-contact.key'
if (Test-Path $secContact) { scp.exe @ssh $secContact "${server}:$remote/sec-contact.key"; if ($LASTEXITCODE -ne 0) { throw 'SEC contact upload failed' } }
} catch {
  # A failed or stopped upload leaves no key or config in the release folder.
  ssh.exe @ssh $server "rm -f $remote/*.key $remote/config.json" | Out-Null; throw
}
$deploy = @'
set -euo pipefail
R=__REMOTE__; B=__BASE__; T=judoju-news-ai-processor:__COMMIT__
# Uploaded keys and config never stay in a release folder, whether the deploy succeeds or fails.
trap 'rm -f "$R"/*.key "$R"/config.json' EXIT
for k in config.json openai.key opendart.key gnews.key finlight.key kis-appkey.key kis-appsecret.key; do [ -f "$R/$k" ] && [ ! -L "$R/$k" ] && [ -s "$R/$k" ] || { echo "UPLOAD_INVALID $k"; exit 8; }; done
chmod 711 "$B" "$B/config"; chmod 711 "$B/secrets"
# Cloud delivery stays off unless push-on switched it on (a missing file is off).
[ -f "$B/push/push.json" ] || { printf '{"enabled":false,"target":"cloud"}' > "$B/push/push.json"; chmod 600 "$B/push/push.json"; }
chmod 711 "$B/push" "$B/intake"
cd "$R"
sudo -n docker build -q -t "$T" . >/dev/null
sudo -n docker run --rm --network none --read-only --entrypoint node "$T" --experimental-strip-types --input-type=module -e "await import('/opt/judoju/workers/ai-processing/runtime/service.mjs'); await import('/opt/judoju/workers/ai-processing/runtime/cli.mjs'); console.log('IMPORT_OK')"
# The bundled intake client resolves from the runtime directory exactly as the service imports it.
sudo -n docker run --rm --network none --read-only --entrypoint node "$T" --input-type=module -e "const { createRequire } = await import('node:module'); const pg = createRequire('/opt/judoju/workers/ai-processing/runtime/intake-client.mjs')('pg'); if (typeof pg.Client !== 'function') process.exit(1); console.log('PG_OK')"
# pdf.js loads offline in the image and reads a small PDF (no network); the Korean CMap file is present.
sudo -n docker run --rm --network none --read-only --entrypoint node "$T" --input-type=module -e "const { extractPdfText } = await import('/opt/judoju/workers/ai-processing/runtime/pdf-extractor.mjs'); const pdfjs = await import('/opt/judoju/workers/ai-processing/node_modules/pdfjs-dist/legacy/build/pdf.mjs'); const fs = await import('node:fs'); if (!fs.existsSync('/opt/judoju/workers/ai-processing/node_modules/pdfjs-dist/cmaps/Adobe-Korea1-UCS2.bcmap')) process.exit(1); const pdf = Buffer.from('JVBERi0xLjQKMSAwIG9iago8PC9UeXBlL0NhdGFsb2cvUGFnZXMgMiAwIFI+PgplbmRvYmoKMiAwIG9iago8PC9UeXBlL1BhZ2VzL0tpZHNbMyAwIFJdL0NvdW50IDE+PgplbmRvYmoKMyAwIG9iago8PC9UeXBlL1BhZ2UvUGFyZW50IDIgMCBSL01lZGlhQm94WzAgMCAyMDAgMjAwXS9Db250ZW50cyA0IDAgUi9SZXNvdXJjZXM8PC9Gb250PDwvRjEgNSAwIFI+Pj4+Pj4KZW5kb2JqCjQgMCBvYmoKPDwvTGVuZ3RoIDQ0Pj4Kc3RyZWFtCkJUIC9GMSAxMiBUZiAxMCAxMDAgVGQgKEp1ZG9qdSBQREYpIFRqIEVUCmVuZHN0cmVhbQplbmRvYmoKNSAwIG9iago8PC9UeXBlL0ZvbnQvU3VidHlwZS9UeXBlMS9CYXNlRm9udC9IZWx2ZXRpY2E+PgplbmRvYmoKdHJhaWxlcgo8PC9Sb290IDEgMCBSPj4KJSVFT0YK', 'base64'); const r = await extractPdfText(new Uint8Array(pdf), pdfjs); if (!r.text.includes('Judoju PDF')) process.exit(1); console.log('PDF_OK')"
# The image passed: install config and keys (staged 0600/0644 beside the live files, then renamed into place).
install -m 644 "$R/config.json" "$B/config/.config.json.new" && mv -f "$B/config/.config.json.new" "$B/config/config.json"
for k in openai opendart gnews finlight; do install -m 600 "$R/$k.key" "$B/secrets/.$k.key.new" && mv -f "$B/secrets/.$k.key.new" "$B/secrets/$k.key"; done
# Both KIS files are checked and staged before either live file changes, so the key and secret are replaced as a pair.
for k in kis-appkey kis-appsecret; do [ -f "$R/$k.key" ] && [ ! -L "$R/$k.key" ] && [ -s "$R/$k.key" ] || { echo KIS_KEY_UPLOAD_INVALID; exit 8; }; done
for k in kis-appkey kis-appsecret; do install -m 600 "$R/$k.key" "$B/secrets/.$k.key.new" || { rm -f "$B/secrets/".kis-*.key.new; echo KIS_KEY_STAGE_FAILED; exit 8; }; done
mv -f "$B/secrets/.kis-appkey.key.new" "$B/secrets/kis-appkey.key" && mv -f "$B/secrets/.kis-appsecret.key.new" "$B/secrets/kis-appsecret.key"
rm -f "$R/kis-appkey.key" "$R/kis-appsecret.key"
if [ -f "$R/serper.key" ] && [ ! -L "$R/serper.key" ] && [ -s "$R/serper.key" ]; then install -m 600 "$R/serper.key" "$B/secrets/optional/.serper.key.new" && mv -f "$B/secrets/optional/.serper.key.new" "$B/secrets/optional/serper.key"; fi
rm -f "$R/serper.key"
if [ -f "$R/sec-contact.key" ] && [ ! -L "$R/sec-contact.key" ] && [ -s "$R/sec-contact.key" ]; then install -m 600 "$R/sec-contact.key" "$B/secrets/optional/.sec-contact.key.new" && mv -f "$B/secrets/optional/.sec-contact.key.new" "$B/secrets/optional/sec-contact.key"; else rm -f "$B/secrets/optional/sec-contact.key"; fi
rm -f "$R/sec-contact.key"; chmod 711 "$B/secrets/optional"
rm -f "$R/config.json" "$R"/openai.key "$R"/opendart.key "$R"/gnews.key "$R"/finlight.key
ln -sfn "$R" "$B/current"
cd "$B/current" && sudo -n docker compose up -d --no-build --force-recreate processor pdf-extractor
for i in $(seq 1 24); do sleep 5; h=$(sudo -n docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' judoju-news-ai-processor-1 2>/dev/null || true); [ "$h" = healthy ] && { echo "HEALTHY image=$T"; exit 0; }; done
echo NOT_HEALTHY; sudo -n docker logs --tail 20 judoju-news-ai-processor-1 2>&1 | cut -c1-300; exit 3
'@
Invoke-Remote ($deploy.Replace('__REMOTE__', $remote).Replace('__BASE__', $base).Replace('__COMMIT__', $commit))
Invoke-Remote $statusScript
