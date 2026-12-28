variable "project_id" {
  description = "Google Cloud Project ID"
  type        = string
  default     = "davenporter-freightfloor"
}

variable "region" {
  description = "Default Google Cloud region"
  type        = string
  default     = "us-central1"
}

variable "suffix" {
  description = "Environment suffix (e.g., '' for prod, '-stg' for staging)"
  type        = string
  default     = ""
}

variable "image_tag" {
  description = "Artifact Registry tag for the site, lobby and loadtest images. scripts/deploy.sh sets it to the short git SHA (via the gitignored infra/image_tag.auto.tfvars) so Terraform, not ad-hoc gcloud updates, owns the running images."
  type        = string
  default     = "latest"
}

variable "site_image" {
  description = "Full image URI override for warehouse-site (empty = <region>-docker.pkg.dev/<project_id>/warehouse/site:<image_tag>)"
  type        = string
  default     = ""
}

variable "lobby_image" {
  description = "Full image URI override for warehouse-lobby (empty = <region>-docker.pkg.dev/<project_id>/warehouse/lobby:<image_tag>)"
  type        = string
  default     = ""
}

variable "loadtest_image" {
  description = "Full image URI override for loadtest-128 job (empty = <region>-docker.pkg.dev/<project_id>/warehouse/loadtest:<image_tag>)"
  type        = string
  default     = ""
}

variable "enable_edge_lb" {
  description = "Whether to provision an optional Cloud Armor edge policy and global HTTPS load balancer"
  type        = bool
  default     = false
}

variable "enable_loadtest_job" {
  description = "Whether to provision the Cloud Run v2 Job loadtest-128"
  type        = bool
  default     = true
}

variable "firestore_database_id" {
  description = "Firestore database ID"
  type        = string
  default     = "(default)"
}

variable "max_warehouses" {
  description = "Maximum number of regional warehouse shards (including dynamic overflow warehouses)"
  type        = number
  default     = 8
}

variable "queue_scale_threshold" {
  description = "Queued driver count threshold before dynamic overflow warehouse shards are provisioned"
  type        = number
  default     = 8
}

variable "enable_rack_lift_minigame" {
  description = "Feature flag to enable the Rack Height Fork-Lift Minigame on regional site shards"
  type        = bool
  default     = true
}

variable "enable_dispatchers_call" {
  description = "Dispatcher's Call A2UI minigame (one Gemini-proposed dispatch choice per Blitz run) on regional site shards"
  type        = bool
  default     = true
}

variable "agent_daily_budget_usd" {
  description = "Daily USD cap across all site shards for autonomous Gemini shift brains and Dispatcher's Call"
  type        = number
  default     = 3
}

variable "nl_command_daily_budget_usd" {
  description = "Daily USD cap across all site shards for natural-language manager orders (nlCommand)"
  type        = number
  default     = 1.5
}

variable "brain_max_rpm_per_site" {
  description = "Maximum Gemini brain calls per minute per regional site shard"
  type        = number
  default     = 120
}

variable "brain_standby_max_rpm_per_site" {
  description = "Maximum per-minute calls while on unbatched Vertex generative standby failover"
  type        = number
  default     = 30
}

variable "spectator_idle_ms" {
  description = "Real ms an inactive spectator socket may remain connected before idle disconnect (4009)"
  type        = number
  default     = 300000
}

variable "autopilot_idle_ms" {
  description = "Real ms an untimed Co-Pilot (autopilot) run (e.g. Free Range) may stay connected without human activity before idle eviction"
  type        = number
  default     = 300000
}

variable "max_concurrent_brain_calls" {
  description = "Maximum concurrent in-flight Gemini brain calls per regional site shard"
  type        = number
  default     = 8
}

variable "vertex_daily_input_token_quota" {
  description = "Hard GCP Cloud Quotas daily input token limit for Gemini 3.5 Flash-Lite (GlobalGenerateContentInputTokensPerDayPerBaseModel)"
  type        = number
  default     = 50000000
}

variable "vertex_per_minute_input_token_quota" {
  description = "Hard GCP Cloud Quotas per-minute input token limit for Gemini 3.5 Flash-Lite (GlobalGenerateContentInputTokensPerMinutePerBaseModel)"
  type        = number
  default     = 1000000
}

variable "model_armor_rpm_quota" {
  description = "Hard GCP Cloud Quotas per-minute request limit for Model Armor (RequestsPerMinute)"
  type        = number
  default     = 120
}

variable "site_cpu" {
  description = "vCPU limit per site shard (week-1 p95 was <5% of 2 vCPU; validated at 32 drivers + 20 agents)"
  type        = string
  default     = "1"
}

variable "site_memory" {
  description = "Memory limit per site shard (week-1 p95 was <=330 MiB)"
  type        = string
  default     = "1Gi"
}

variable "billing_account_id" {
  description = "Cloud Billing account (XXXXXX-XXXXXX-XXXXXX) that owns the project, used for the monthly budget alert. Set it in the gitignored infra/terraform.tfvars; empty skips the budget."
  type        = string
  default     = ""
}

variable "monthly_budget_usd" {
  description = "Monthly project budget; alerts billing admins at 50/90/100% actual and 100% forecast"
  type        = number
  default     = 400
}

variable "ga_measurement_id" {
  description = "GA4 web stream measurement ID (G-XXXXXXXXXX) served to the client by the lobby; empty disables analytics. Only applied to the prod stack (suffix = \"\")."
  type        = string
  default     = ""
}
