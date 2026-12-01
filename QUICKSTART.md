# Quickstart: your first song in five minutes

You'll start the API, sign up, generate a song with a **test key** (free, uses a mock model), and download it.
Every step is copy-paste. There are two versions: **bash** (macOS, Linux, Git Bash, WSL) and **PowerShell** (Windows).

You need Docker. The bash version also needs `curl` and `jq`.

## 1. Start everything

```
docker compose up -d --build
```

Wait until this prints `{"status":"ok",...}` (about 30 seconds the first time):

```
curl http://localhost:3000/health
```

## 2. Sign up and get your test key

(Prefer a browser? Create the account at http://localhost:3000/dashboard instead, copy the key it shows, and set it in your terminal: `KEY=sk_test_...` in bash, or `$key = 'sk_test_...'; $h = @{ Authorization = "Bearer $key" }` in PowerShell. Then continue with step 3.)

The response contains your first API key. It is shown **only once**, so the commands below save it in a variable.

**bash**

```bash
EMAIL="dev-$RANDOM$RANDOM@example.com"
KEY=$(curl -s -X POST http://localhost:3000/v1/accounts \
  -H 'Content-Type: application/json' \
  -d "{\"email\": \"$EMAIL\", \"password\": \"a-long-password\"}" | jq -r .api_key.key)
echo "Your key: $KEY"
```

**PowerShell**

```powershell
$email = "dev-$(Get-Random)@example.com"
$signup = Invoke-RestMethod -Method Post -Uri http://localhost:3000/v1/accounts -DisableKeepAlive `
  -ContentType 'application/json' -Body (@{ email = $email; password = 'a-long-password' } | ConvertTo-Json)
$key = $signup.api_key.key
$h = @{ Authorization = "Bearer $key" }
"Your key: $key"
```

## 3. Start a generation

Generation is asynchronous: you get a job back at once (`202`, status `queued`), and a worker makes the song.
The `Idempotency-Key` header makes it safe to retry this request: the same key never creates or bills twice.

**bash**

```bash
JOB=$(curl -s -X POST http://localhost:3000/v1/generations \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -H "Idempotency-Key: quickstart-$RANDOM$RANDOM" \
  -d '{"prompt": "uplifting acoustic pop for a travel vlog", "duration_sec": 30}' | jq -r .id)
echo "Job: $JOB"
```

**PowerShell**

```powershell
$job = Invoke-RestMethod -Method Post -Uri http://localhost:3000/v1/generations -DisableKeepAlive `
  -Headers ($h + @{ 'Idempotency-Key' = "quickstart-$(Get-Random)" }) -ContentType 'application/json' `
  -Body (@{ prompt = 'uplifting acoustic pop for a travel vlog'; duration_sec = 30 } | ConvertTo-Json)
"Job: $($job.id)"
```

## 4. Wait for it to finish

The status goes `queued` → `running` → `succeeded` (or `failed`). With a test key this takes a few seconds.

**bash**

```bash
for i in $(seq 1 60); do
  RESULT=$(curl -s http://localhost:3000/v1/generations/$JOB -H "Authorization: Bearer $KEY")
  STATUS=$(echo "$RESULT" | jq -r .status)
  echo "Status: $STATUS"
  if [ "$STATUS" != queued ] && [ "$STATUS" != running ]; then break; fi
  sleep 2
done
echo "$RESULT" | jq .
```

**PowerShell**

```powershell
do {
  Start-Sleep -Seconds 2
  $result = Invoke-RestMethod -Uri "http://localhost:3000/v1/generations/$($job.id)" -Headers $h -DisableKeepAlive
  "Status: $($result.status)"
} while ($result.status -in 'queued', 'running')
$result | ConvertTo-Json -Depth 5
```

## 5. Download the song

`output.audio_url` is a signed link that expires (after 1 hour by default). Fetch the job again for a fresh one.

**bash**

```bash
curl -s -o song.wav "$(echo "$RESULT" | jq -r .output.audio_url)"
ls -l song.wav
```

**PowerShell**

```powershell
Invoke-WebRequest -Uri $result.output.audio_url -OutFile song.wav -UseBasicParsing
Get-Item song.wav
```

That's it: `song.wav` is your first song. (Test keys use a mock model, so it is a soft test tone, not real music.)

## What next

- **Get notified instead of polling:** register a webhook. See [Webhooks in the README](README.md#webhooks).
- **Real music:** live keys (`sk_live_...`) call a real model and use your plan's credits.
  They need a verified email and a paid plan. See [API keys in the README](README.md#api-keys).
- **Every endpoint:** browse the API docs at http://localhost:3000/docs (the spec itself is at `/openapi.json`, and in [docs/openapi.json](docs/openapi.json)).
- **Your usage, keys and audit log:** log in to the dashboard at http://localhost:3000/dashboard.
