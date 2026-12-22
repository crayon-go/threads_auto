# Model Configuration

## Bedrock Profiles

All Claude features now use `CLAUDE_MODEL` (currently Opus 5.6), passed unchanged as the Anthropic Bedrock SDK's `model`. The former fast-model setting is ignored. An application inference profile ARN does not require switching to another request API. Set `BEDROCK_REGION` for the profile's invocation region. See [Opus unification and nine real checks](OPUS_UNIFICATION.md).

Claude Code's shell variables are not this app's configuration interface. The app does not source `~/.zshrc`. On 2026-09-22 the private local configuration was aligned with:

| App setting | Shell source |
|---|---|
| `CLAUDE_MODEL` | `ANTHROPIC_DEFAULT_OPUS_MODEL` |
| `CLAUDE_FAST_MODEL` | `ANTHROPIC_DEFAULT_HAIKU_MODEL` |

At that historical checkpoint both roles used application inference profile ARNs in `ap-northeast-2`. The app now has a single Claude model role; the old main/fast split described below is retained as execution history. Credentials and account-specific ARNs are not included in this document.

### Opus 5.6 Update on 2026-12-22

- `ANTHROPIC_DEFAULT_OPUS_MODEL` moved to a new application profile that maps to `anthropic.claude-opus-5-6` (ACTIVE). `CLAUDE_MODEL` was updated to it; the Opus 5.5 profile is due to be deleted.
- No client change was needed: the app already sends adaptive thinking with `tool_choice: auto`, uses no strict schema, and replays no conversation history. Opus 5.6 requires 30-day data retention; the live calls below succeeded.
- The unset-`CLAUDE_MODEL` fallback is now `global.anthropic.claude-opus-5-6` (ACTIVE in `ap-northeast-2`) or `claude-opus-5-6` on the 1st-party API.
- Live checks against a temporary copy of the database, with no Threads or Coupang request (Coupang products were synthetic): connection, post, post with a photo, four styles, topic planning and editing, reply, topic tag, Coupang keywords and post. All ten model calls succeeded; the largest output was 1,616 tokens. Photo screening is turned off in settings and was not exercised.

### Opus 5.5 Update on 2026-09-25

- `ANTHROPIC_DEFAULT_OPUS_MODEL` moved to a new application profile. A read-only Bedrock `GetInferenceProfile` call showed it maps to `anthropic.claude-opus-5-5`. The previous profile in `.env.local` returned "Inference profile not found", so `CLAUDE_MODEL` was updated. The Haiku profile is unchanged (`anthropic.claude-haiku-4-5-20251001-v1:0`).
- Opus 5.5 rejects `thinking: {type: 'disabled'}` and forced `tool_choice` (`tool`/`any`) with HTTP 400. The client now sends both only to a dedicated `CLAUDE_FAST_MODEL`. When the fast tier falls back to `CLAUDE_MODEL`, it gets adaptive thinking and `tool_choice: auto`, plus a system instruction to call the tool. A main-model reply without the tool call is `invalid_output` and is not retried automatically.
- Opus 5.5's default effort is `medium` (Opus 5: `high`). The app does not set `effort`, so it uses the new default.
- The unset-`CLAUDE_MODEL` fallback is now `global.anthropic.claude-opus-5-5` (confirmed ACTIVE in `ap-northeast-2`) or `claude-opus-5-5` on the 1st-party API.
- The Bedrock API key in `.env.local` was rejected with 403. It was replaced with the rotated key from the shell configuration (still ignored, 0600). The two 403 requests were rejected at authentication.
- Approved live checks, using the real client with application logging stubbed out (no DB access) and synthetic inputs only:
  - Opus 5.5, text (connection test): answered as expected in about 1.8 seconds (38 in / 8 out tokens).
  - Opus 5.5, structured with a synthetic image and `tool_choice: auto`: called the tool with the correct shape and color in about 5.0 seconds (570 in / 70 out).
  - Haiku fast tier, forced tool with thinking disabled: valid result in about 1.0 second (728 in / 33 out).
  - Three successful provider requests in total, zero retries. No Threads/R2/Azure request or post/reply change was made.

### Haiku 5.5 Update on 2026-10-08

- `ANTHROPIC_DEFAULT_HAIKU_MODEL` moved to a new application profile. A read-only Bedrock `GetInferenceProfile` call showed it maps to `anthropic.claude-haiku-5-5` (status ACTIVE). The previous `CLAUDE_FAST_MODEL` profile returned "Inference profile not found", so the fast tier would have failed from its next call; it was updated in `.env.local` (still ignored, 0600). Its last successful call was on 2026-10-05.
- Haiku 5.5 still accepts the fast-tier request shape — `thinking: {type: 'disabled'}` with a forced `tool_choice` — unlike Opus 5.5. No client change was needed.
- One live check with a synthetic spam-judgement prompt in that exact shape: valid tool result (525 in / 35 out tokens, zero thinking tokens). No Threads/R2/Azure request or post/reply change was made.
- The fast tier is used for spam/caution judgement of comments and for merging deletion reasons that mean the same thing.

### Topic Planning Update on 2026-10-13

Live Sonnet 5.5 / Opus 5.5 comparisons led to using the main model (`CLAUDE_MODEL`, currently Opus 5.5)
for topic planning and a separate semantic editing pass. The full persona remains in the writer, while
career/interests are omitted from planning to reduce topic anchoring. Explicit calculation wording in
styled drafts triggers a main-model logic review. At that checkpoint fast comment classification still used Haiku; the later unification below supersedes it.

### All-Claude Opus Unification on 2026-10-13

Removed fast-tier selection and thinking switches from the shared client and all callers.
Comment classification, photo categorization, tag suggestion and deletion-rule matching now
use the same configured Opus as writing. Nine actual provider responses all identified
`claude-opus-5-5`, including with the obsolete fast setting still present. Full details are
in [Opus unification](OPUS_UNIFICATION.md).

## Azure Image Deployment

- Deployment: `gpt-image-2.5-sunburst`.
- The supplied `/openai/v1/images/generations` URL identifies the Azure resource. `AZURE_OPENAI_ENDPOINT` can contain its HTTPS origin or a supported v1 image endpoint; the client normalizes it before constructing URLs.
- Existing Studio and media variation workflows require a source photo. They still call `/openai/v1/images/edits?api-version=preview`, sending the source and configured deployment in multipart form data. They do **not** discard the source and silently switch to text-only generations.
- Live testing confirmed that this deployment supports edits with `quality=low`, `n=1`, `size=1024x1024` and PNG output. It explicitly rejects `input_fidelity` with HTTP 400 (`invalid_input_fidelity_model`), so the client omits that field only for `gpt-image-2.5-sunburst`. Existing deployments keep their previous request fields. High quality, multiple outputs and preservation of a real person's appearance were not verified by this synthetic-image test; do not use an original-photo publishing fallback.
- New Studio jobs prefer the first configured deployment. Stored jobs retain their model identity; an explicit retry of an old job still uses its saved deployment and can fail if that deployment is unavailable on the current resource. Existing images/history are not rewritten.
- Old fixed price estimates are not applied to Sunburst. The UI reports token usage and directs billing checks to Azure usage data.

### FTL Lab APIM Gateway (2026-10-24)

`IMAGE_PROVIDER` selects the route. `azure` (default) keeps the direct resource call above. `ftllab` sends the same multipart edit to `{FTLLAB_APIM_BASE_URL}/images/edits` with only the `Ocp-Apim-Subscription-Key` header (key from `FTLLAB_APIM_KEY`), no `api-key` header and no `api-version` query. The deployment goes in the `model` field. Deployments come from `FTLLAB_IMAGE_DEPLOYMENTS` (comma-separated, first is the default, default `gpt-image-2.5-sunburst`; `gpt-image-2.5-flare` is the other gateway deployment). An unknown `IMAGE_PROVIDER` value counts as unconfigured, so a typo cannot send a key to the wrong route.

The gateway is **not usable yet**. Live checks with synthetic prompts, all `quality=low`:

| Request | Result |
|---|---|
| `POST /images/generations` 1024x1024, n=1 | 200, 12.6s, `x-ms-deployment-name: gpt-image-2.5-sunburst`, usage in 17 / out 196 tokens |
| same, 1536x1024 | 200, 11.4s, 1536x1024 PNG, out 158 tokens |
| same, n=2 | 200, 15.6s, two images, out 391 tokens |
| same, `stream: true, partial_images: 1` | 200 `text/event-stream`, `image_generation.partial_image` at 8.6s, `completed` at 12.5s with usage |
| OpenAI Python SDK 2.36 (`base_url=.../openai/v1`, `api_key="unused"`, `default_headers` with the subscription key) | `images.generate` 200, 14.2s |
| wrong deployment name | 404 `DEPLOYMENT_NOT_AVAILABLE` |
| `POST /images/edits` (with or without `api-version`), `/images/variations`, `/openai/deployments/{d}/images/edits` | 404 `Resource not found` (APIM has no such operation) |
| `GET /models`, `GET /deployments` | 404 — no deployment listing on the gateway |

Every workflow in this app edits a source photo, so switching to text-only generations is not an option (see above). Switch `IMAGE_PROVIDER` to `ftllab` once the gateway exposes `/openai/v1/images/edits`, then re-verify edits with one low-quality image. The client keeps its own `fetch` instead of the OpenAI SDK: the SDK works for generations, but the existing timeout, cancellation, redirect and redaction handling is built around `fetch`.

Also on 2026-10-24 the configured direct Azure resource host returned NXDOMAIN, so the default route cannot edit either until `AZURE_OPENAI_ENDPOINT` points at a live resource.

### Gateway Becomes the Default (2026-10-28)

The image route moved from direct Azure to the gateway, and the gateway now exposes `/images/edits`. `ftllab` is the default when `IMAGE_PROVIDER` is unset; `azure` remains for the old direct route (deployment listing still exists only there). The subscription key is stored in the ignored `.env.local` (0600) as `FTLLAB_APIM_KEY`, with `FTLLAB_IMAGE_DEPLOYMENTS=gpt-image-2.5-sunburst,gpt-image-2.5-flare` so Studio can pick flare as the fallback. There is no automatic switch to flare: a failed paid edit may already have been generated, so a retry on another deployment stays an explicit choice.

Live checks with a synthetic 256x256 PNG (blue circle), prompt "add a small yellow star", `quality=low`, `n=1`, `size=1024x1024`, `output_format=png`:

| Request | Result |
|---|---|
| `POST /images/edits` without `image` | 400 `missing_required_parameter` (route exists; was 404 on 10-24) |
| sunburst edit | 200, 18.4s, usage in 289 (image 256) / out 196 tokens; circle kept, star added |
| flare edit with `input_fidelity=high` | 400 `invalid_input_fidelity_model` |
| flare edit without it | 200, 13.0s, same usage; circle kept, star added |

So the client now omits `input_fidelity` for every `gpt-image-2.5-*` deployment, not just sunburst. Edit responses carry no `x-ms-deployment-name`; jobs keep recording the requested `model`. Identity preservation on real photos and high quality were not part of this check.

### Route and Default Model Move to the Settings Screen (2026-10-30)

`IMAGE_PROVIDER` and `FTLLAB_IMAGE_DEPLOYMENTS` are no longer read. The route (FTL Lab gateway / Azure direct) and the default gateway model (sunburst / flare) are chosen in Settings → 운영 and stored as `image_provider` and `image_deployments` (default `gpt-image-2.5-sunburst,gpt-image-2.5-flare`). Keys and endpoints stay in `.env.local`.

## Local Handling and Verification

The supplied Azure key is stored only in the ignored `.env.local` (0600). The shell configuration and other credentials were not changed. After edits, restart from the project environment; exported shell variables can otherwise override `.env.local`. Keep `ENABLE_SCHEDULER=0` during verification.

Focused checks cover exact Bedrock profile forwarding, configured region, primary image deployment selection, endpoint normalization and preservation of source-photo edits. Mock tests alone do not prove IAM permissions, deployment availability, pricing or generated-image quality. The separately approved live checks below add evidence for the specific requests tested, not every model capability. Further paid work still requires approval.

The earlier cold backup predates this model configuration update. Restoring it also restores its earlier environment configuration; review models and credentials before resuming work.

### Checks Performed on 2026-09-22

- Four focused suites passed 179 tests, including new profile-forwarding, image-endpoint/deployment and primary-model-selection checks. Typecheck, scoped lint and production build passed.
- Two processes were found serving the same project on port 4830. After user approval and confirming no active jobs, both were stopped and a single loopback-only production server was started with `ENABLE_SCHEDULER=0`.
- Relevant inherited model/image variables were unset for build/start so `.env.local` supplies the intended values. The private shell file was read for literal profile assignments, not executed or changed.
- Settings returned HTTP 200 and displayed the configured main profile and new image deployment. Main/fast configuration matched the Opus/Haiku shell profiles, the configured Azure origin matched, and API keys were absent from the rendered HTML.
- At this configuration-only checkpoint, no live Bedrock/Azure generation/editing request, Threads publication, token refresh, schema migration, historical model rewrite, commit or push had been performed. The user subsequently approved the live checks below.

### Approved Live Checks on 2026-09-22

- Used the actual Claude/Azure client code in a temporary probe, with only application logging/redaction dependencies isolated to avoid production DB access. Configuration and credentials came from the ignored local environment. Inputs were synthetic, not persona content, posts, replies or personal photos.
- Opus application profile: forced structured tool response with adaptive thinking, 1024 output-token ceiling, returned the expected `{ok:true}` in about 1.6 seconds.
- Haiku application profile: forced structured tool response with thinking disabled, 128 output-token ceiling, returned the expected `{ok:true}` in about 0.9 seconds.
- Sunburst edits: the first request was rejected for unsupported `input_fidelity`. After a model-specific code correction, one explicit second request succeeded in about 25.2 seconds and returned one 1024x1024 PNG. Reported usage was 1072 input tokens and 196 output tokens; this is not a verified currency charge.
- Visual inspection of the synthetic output showed the original blue circle/grey triangle and the requested yellow star. This does not validate identity preservation on real photos or high/multiple-image settings.
- Total provider POST requests: four (two Bedrock successes, one Azure rejection, one Azure success). Automatic retries: zero. An initial local probe setup error occurred before any provider request and was corrected without another paid operation.
- No Studio job/asset was registered and no Threads/R2 request or post/reply modification was performed. Sonnet and Fable were not called because neither is an active application role.
- The corrected request is covered by the focused client/UI tests (106 passed), typecheck and lint. Existing historical models still send `input_fidelity=high`; the UI no longer describes high quality as a guarantee of face preservation.
- Rebuilt and restarted the single loopback production server with the correction. Settings returned HTTP 200 with the intended model/profile configuration; the boot log confirms scheduler OFF. No automatic publishing or commit/push was enabled.
