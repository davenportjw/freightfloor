data "google_project" "current" {
  project_id = var.project_id
}

locals {
  image_repo     = "${var.region}-docker.pkg.dev/${var.project_id}/warehouse"
  site_image     = var.site_image != "" ? var.site_image : "${local.image_repo}/site:${var.image_tag}"
  lobby_image    = var.lobby_image != "" ? var.lobby_image : "${local.image_repo}/lobby:${var.image_tag}"
  loadtest_image = var.loadtest_image != "" ? var.loadtest_image : "${local.image_repo}/loadtest:${var.image_tag}"
  role_suffix    = replace(var.suffix, "-", "_")

  services = [
    "run.googleapis.com",
    "artifactregistry.googleapis.com",
    "cloudbuild.googleapis.com",
    "aiplatform.googleapis.com",
    "generativelanguage.googleapis.com",
    "apikeys.googleapis.com",
    "firestore.googleapis.com",
    "pubsub.googleapis.com",
    "secretmanager.googleapis.com",
    "modelarmor.googleapis.com",
    "cloudquotas.googleapis.com",
    "cloudresourcemanager.googleapis.com",
    "iam.googleapis.com",
    "storage.googleapis.com",
    "bigquery.googleapis.com",
    "billingbudgets.googleapis.com",
    "cloudbilling.googleapis.com",
  ]

  sites = {
    den-1 = { min = 0, idle = "break", agents = 20 }
    slc-2 = { min = 0, idle = "break", agents = 12 }
    phx-3 = { min = 0, idle = "break", agents = 12 }
    abq-4 = { min = 0, idle = "break", agents = 12 }
  }
}

# 1. Enable Required Google Cloud APIs
resource "google_project_service" "apis" {
  for_each           = toset(local.services)
  project            = var.project_id
  service            = each.value
  disable_on_destroy = false
}

# 2. Artifact Registry Repository with Cleanup Policy (keep last 5 images)
resource "google_artifact_registry_repository" "warehouse" {
  count         = var.suffix == "" ? 1 : 0
  project       = var.project_id
  location      = var.region
  repository_id = "warehouse"
  description   = "Container images for Warehouse multiplayer distribution network"
  format        = "DOCKER"

  cleanup_policies {
    id     = "keep-recent-5"
    action = "KEEP"
    most_recent_versions {
      keep_count = 5
    }
  }

  # A KEEP rule alone deletes nothing: this DELETE rule removes versions older than 7 days,
  # and the KEEP rule above (which takes precedence) protects the 5 most recent per image.
  cleanup_policies {
    id     = "delete-older-than-7d"
    action = "DELETE"
    condition {
      older_than = "604800s"
    }
  }

  depends_on = [google_project_service.apis]
}

# 2b. Remote Terraform State GCS Bucket (Versioning + Uniform Access + Public Access Prevention)
resource "google_storage_bucket" "tfstate" {
  count                       = var.suffix == "" ? 1 : 0
  project                     = var.project_id
  name                        = "${var.project_id}-tfstate"
  location                    = upper(var.region)
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  versioning {
    enabled = true
  }

  lifecycle {
    prevent_destroy = true
  }

  depends_on = [google_project_service.apis]
}

# 3. Least-Privilege Custom IAM Roles & Service Accounts
resource "google_project_iam_custom_role" "vertex_predict" {
  project     = var.project_id
  role_id     = "warehouseVertexPredict${local.role_suffix}"
  title       = "Warehouse Vertex AI Online Prediction Only (${var.suffix == "" ? "prod" : var.suffix})"
  description = "Least-privilege role granting only online Gemini inference and Decisions API evaluation (no training, jobs, or endpoint deployment)"
  permissions = [
    "aiplatform.endpoints.predict",
    "aiplatform.interactions.create",
  ]

  depends_on = [google_project_service.apis]
}

resource "google_project_iam_custom_role" "modelarmor_sanitize" {
  project     = var.project_id
  role_id     = "warehouseModelArmorSanitize${local.role_suffix}"
  title       = "Warehouse Model Armor Sanitize Only (${var.suffix == "" ? "prod" : var.suffix})"
  description = "Least-privilege role granting only Model Armor prompt and model-response sanitization permissions"
  permissions = [
    "modelarmor.templates.useToSanitizeUserPrompt",
    "modelarmor.templates.useToSanitizeModelResponse",
  ]

  depends_on = [google_project_service.apis]
}

resource "google_service_account" "site" {
  project      = var.project_id
  account_id   = "warehouse-site${var.suffix}"
  display_name = "Warehouse Site Server (${var.suffix == "" ? "prod" : var.suffix})"
}

resource "google_service_account" "lobby" {
  project      = var.project_id
  account_id   = "warehouse-lobby${var.suffix}"
  display_name = "Warehouse Lobby Server (${var.suffix == "" ? "prod" : var.suffix})"
}

resource "google_service_account" "pubsub_push" {
  project      = var.project_id
  account_id   = "warehouse-pubsub-push${var.suffix}"
  display_name = "Warehouse Pub/Sub Push Invoker (${var.suffix == "" ? "prod" : var.suffix})"
}

resource "google_service_account" "loadtest" {
  project      = var.project_id
  account_id   = "warehouse-loadtest${var.suffix}"
  display_name = "Warehouse Loadtest & Gemini Pilots (${var.suffix == "" ? "prod" : var.suffix})"
}

resource "google_service_account" "cloudbuild" {
  count        = var.suffix == "" ? 1 : 0
  project      = var.project_id
  account_id   = "warehouse-cloudbuild"
  display_name = "Warehouse Cloud Build Builder (Least Privilege)"
}

resource "google_artifact_registry_repository_iam_member" "cloudbuild_writer" {
  count      = var.suffix == "" ? 1 : 0
  project    = var.project_id
  location   = var.region
  repository = google_artifact_registry_repository.warehouse[0].name
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:${google_service_account.cloudbuild[0].email}"
}

resource "google_project_iam_member" "cloudbuild_logging" {
  count   = var.suffix == "" ? 1 : 0
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.cloudbuild[0].email}"
}

resource "google_project_iam_member" "cloudbuild_storage_viewer" {
  count   = var.suffix == "" ? 1 : 0
  project = var.project_id
  role    = "roles/storage.objectViewer"
  member  = "serviceAccount:${google_service_account.cloudbuild[0].email}"
}

# Site SA: scoped strictly to custom Vertex predict, custom Model Armor sanitize, and Firestore user.
# Pub/Sub publisher and Secret Manager accessor are bound at the individual topic/secret resource level below.
resource "google_project_iam_member" "site_roles" {
  for_each = {
    vertex_predict      = google_project_iam_custom_role.vertex_predict.name
    modelarmor_sanitize = google_project_iam_custom_role.modelarmor_sanitize.name
    datastore           = "roles/datastore.user"
  }
  project = var.project_id
  role    = each.value
  member  = "serviceAccount:${google_service_account.site.email}"
}

resource "google_project_iam_member" "lobby_datastore" {
  project = var.project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.lobby.email}"
}

# Loadtest SA: scoped strictly to custom Vertex predict (aiplatform.endpoints.predict only).
resource "google_project_iam_member" "loadtest_aiplatform" {
  project = var.project_id
  role    = google_project_iam_custom_role.vertex_predict.name
  member  = "serviceAccount:${google_service_account.loadtest.email}"
}

# 4. Secret Manager: Ticket HMAC Key (never hardcoded in repo)
resource "random_password" "ticket_hmac_key" {
  length  = 64
  special = false
}

resource "google_secret_manager_secret" "ticket_hmac_key" {
  project   = var.project_id
  secret_id = "ticket-hmac-key${var.suffix}"

  replication {
    auto {}
  }

  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "ticket_hmac_key" {
  secret      = google_secret_manager_secret.ticket_hmac_key.id
  secret_data = random_password.ticket_hmac_key.result
}

resource "google_secret_manager_secret_iam_member" "site_secret_accessor" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.ticket_hmac_key.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.site.email}"
}

resource "google_secret_manager_secret_iam_member" "lobby_secret_accessor" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.ticket_hmac_key.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.lobby.email}"
}

# 4b. Legacy Secret Manager Fallback: Gemini Decisions API Key
# `@warehouse/site` now calls `gemini-decision-2` natively over Google Cloud Vertex AI ADC
# (`POST /v1beta1/projects/<project>/locations/global/decisions`). Kept as an inactive hot-fallback secret
# so rolling image updates before/during IAM role propagation never drop Decisions coverage.
resource "google_apikeys_key" "gemini_decisions" {
  project      = var.project_id
  name         = "warehouse-decisions-key${var.suffix}"
  display_name = "Warehouse Gemini Decisions API Key (${var.suffix == "" ? "prod" : var.suffix})"

  restrictions {
    api_targets {
      service = "generativelanguage.googleapis.com"
    }
  }

  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret" "gemini_decisions_api_key" {
  project   = var.project_id
  secret_id = "gemini-decisions-api-key${var.suffix}"

  replication {
    auto {}
  }

  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "gemini_decisions_api_key" {
  secret      = google_secret_manager_secret.gemini_decisions_api_key.id
  secret_data = google_apikeys_key.gemini_decisions.key_string
}

resource "google_secret_manager_secret_iam_member" "site_decisions_secret_accessor" {
  project   = var.project_id
  secret_id = google_secret_manager_secret.gemini_decisions_api_key.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.site.email}"
}

# 5. Firestore Native Database & TTL Policy on `journal` collection group (`expireAt` field)
resource "google_firestore_database" "default" {
  count       = var.suffix == "" ? 1 : 0
  project     = var.project_id
  name        = var.firestore_database_id
  location_id = var.region
  type        = "FIRESTORE_NATIVE"

  lifecycle {
    prevent_destroy = true
  }

  depends_on = [google_project_service.apis]
}

resource "google_firestore_field" "journal_ttl" {
  count      = var.suffix == "" ? 1 : 0
  project    = var.project_id
  database   = google_firestore_database.default[0].name
  collection = "journal"
  field      = "expireAt"

  ttl_config {}

  depends_on = [google_firestore_database.default]
}

# Daily Shift leaderboard rows (daily/{dayKey}/daily_scores/{clientId}) expire 30 days after their day.
resource "google_firestore_field" "daily_scores_ttl" {
  count      = var.suffix == "" ? 1 : 0
  project    = var.project_id
  database   = google_firestore_database.default[0].name
  collection = "daily_scores"
  field      = "expireAt"

  ttl_config {}

  depends_on = [google_firestore_database.default]
}

# Synced Blitz Heat room mappings (heat_rooms/{roomCode}) expire automatically after their TTL.
resource "google_firestore_field" "heat_rooms_ttl" {
  count      = var.suffix == "" ? 1 : 0
  project    = var.project_id
  database   = google_firestore_database.default[0].name
  collection = "heat_rooms"
  field      = "expireAt"

  ttl_config {}

  depends_on = [google_firestore_database.default]
}

# 6. Pub/Sub Topics, Subscriptions & Resource-Scoped IAM for Cross-Site Transfers
resource "google_pubsub_topic" "site_transfers_dlq" {
  project    = var.project_id
  name       = "site-transfers-dlq${var.suffix}"
  depends_on = [google_project_service.apis]
}

resource "google_pubsub_topic" "site_transfers" {
  project    = var.project_id
  name       = "site-transfers${var.suffix}"
  depends_on = [google_project_service.apis]
}

# Site SA can publish ONLY to the site-transfers topic (not project-wide).
resource "google_pubsub_topic_iam_member" "site_transfers_publisher" {
  project = var.project_id
  topic   = google_pubsub_topic.site_transfers.name
  role    = "roles/pubsub.publisher"
  member  = "serviceAccount:${google_service_account.site.email}"
}

# Pub/Sub service agent can mint OIDC push tokens ONLY for warehouse-pubsub-push SA.
resource "google_service_account_iam_member" "pubsub_push_token_creator" {
  service_account_id = google_service_account.pubsub_push.name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "serviceAccount:service-${data.google_project.current.number}@gcp-sa-pubsub.iam.gserviceaccount.com"
  depends_on         = [google_pubsub_topic.site_transfers]
}

# Pub/Sub service agent can publish dead-lettered messages ONLY to site-transfers-dlq.
resource "google_pubsub_topic_iam_member" "pubsub_dlq_publisher" {
  project = var.project_id
  topic   = google_pubsub_topic.site_transfers_dlq.name
  role    = "roles/pubsub.publisher"
  member  = "serviceAccount:service-${data.google_project.current.number}@gcp-sa-pubsub.iam.gserviceaccount.com"
}

# 6b. Model Armor Template & GCP Cloud Quotas / Hard AI Usage Caps
resource "google_model_armor_template" "warehouse_orders" {
  project     = var.project_id
  location    = var.region
  template_id = "warehouse-orders${var.suffix}"

  filter_config {
    pi_and_jailbreak_filter_settings {
      filter_enforcement = "ENABLED"
      confidence_level   = "LOW_AND_ABOVE"
    }
    malicious_uri_filter_settings {
      filter_enforcement = "ENABLED"
    }
    rai_settings {
      rai_filters {
        filter_type      = "DANGEROUS"
        confidence_level = "MEDIUM_AND_ABOVE"
      }
      rai_filters {
        filter_type      = "HATE_SPEECH"
        confidence_level = "MEDIUM_AND_ABOVE"
      }
      rai_filters {
        filter_type      = "HARASSMENT"
        confidence_level = "MEDIUM_AND_ABOVE"
      }
      rai_filters {
        filter_type      = "SEXUALLY_EXPLICIT"
        confidence_level = "MEDIUM_AND_ABOVE"
      }
    }
  }

  depends_on = [google_project_service.apis]
}

resource "google_cloud_quotas_quota_adjuster_settings" "disable_auto_increase" {
  count      = var.suffix == "" ? 1 : 0
  parent     = "projects/${var.project_id}"
  enablement = "DISABLED"
  depends_on = [google_project_service.apis]
}

resource "google_cloud_quotas_quota_preference" "vertex_daily_tokens_cap" {
  count                = var.suffix == "" ? 1 : 0
  parent               = "projects/${var.project_id}"
  name                 = "vertex-gemini-flash-lite-daily-input-tokens"
  service              = "aiplatform.googleapis.com"
  quota_id             = "GlobalGenerateContentInputTokensPerDayPerBaseModel"
  dimensions           = { base_model = "gemini-3.5-flash-lite-qcd" }
  ignore_safety_checks = "QUOTA_DECREASE_PERCENTAGE_TOO_HIGH"
  justification        = "Hard daily input token cap for Freight Floor Gemini 3.5 Flash-Lite fleet"

  quota_config {
    preferred_value = tostring(var.vertex_daily_input_token_quota)
  }

  depends_on = [google_project_service.apis]
}

resource "google_cloud_quotas_quota_preference" "vertex_rpm_tokens_cap" {
  count                = var.suffix == "" ? 1 : 0
  parent               = "projects/${var.project_id}"
  name                 = "vertex-gemini-flash-lite-per-min-input-tokens"
  service              = "aiplatform.googleapis.com"
  quota_id             = "GlobalGenerateContentInputTokensPerMinutePerBaseModel"
  dimensions           = { base_model = "gemini-3.5-flash-lite-qcd" }
  ignore_safety_checks = "QUOTA_DECREASE_PERCENTAGE_TOO_HIGH"
  justification        = "Hard per-minute input token cap for Freight Floor Gemini 3.5 Flash-Lite fleet"

  quota_config {
    preferred_value = tostring(var.vertex_per_minute_input_token_quota)
  }

  depends_on = [google_project_service.apis]
}

resource "google_cloud_quotas_quota_preference" "model_armor_rpm_cap" {
  count                = var.suffix == "" ? 1 : 0
  parent               = "projects/${var.project_id}"
  name                 = "modelarmor-requests-per-minute-cap"
  service              = "modelarmor.googleapis.com"
  quota_id             = "RequestsPerMinute"
  ignore_safety_checks = "QUOTA_DECREASE_PERCENTAGE_TOO_HIGH"
  justification        = "Hard per-minute request cap for Model Armor prompt/response screening"

  quota_config {
    preferred_value = tostring(var.model_armor_rpm_quota)
  }

  depends_on = [google_project_service.apis]
}

# 7. Cloud Run v2 Services: 4 Sites (den-1, slc-2, phx-3, abq-4)
resource "google_cloud_run_v2_service" "site" {
  for_each            = local.sites
  project             = var.project_id
  name                = "site-${each.key}${var.suffix}"
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_ALL"
  deletion_protection = false


  # Always serve the latest revision. Without this, an out-of-band `gcloud run services
  # update-traffic` (e.g. removing a tag) pins a named revision and later applies create
  # new revisions that silently receive no traffic.
  traffic {
    type    = "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST"
    percent = 100
  }

  template {
    service_account                  = google_service_account.site.email
    timeout                          = "3600s"
    max_instance_request_concurrency = 300

    scaling {
      min_instance_count = var.suffix == "-stg" ? 0 : each.value.min
      max_instance_count = 1
    }

    containers {
      image = local.site_image

      resources {
        cpu_idle = false
        # Right-sized from week-1 metrics (p95 CPU 1-4% of 2 vCPU, p95 memory <=330 MiB of
        # 4 GiB) and a 32-driver + 20-agent load test; 1 vCPU / 1 GiB halves instance cost.
        # Startup boost shortens snapshot-restore cold starts at no steady-state cost.
        startup_cpu_boost = true
        limits = {
          cpu    = var.site_cpu
          memory = var.site_memory
        }
      }

      env {
        name  = "GCP_PROJECT_ID"
        value = var.project_id
      }
      env {
        name  = "SITE_ID"
        value = each.key
      }
      env {
        name  = "SUFFIX"
        value = var.suffix
      }
      env {
        name  = "IDLE_POLICY"
        value = each.value.idle
      }
      env {
        name  = "AGENTS"
        value = tostring(each.value.agents)
      }
      env {
        name  = "GEMINI_MODEL"
        value = "gemini-3.5-flash-lite"
      }
      env {
        name  = "GEMINI_LOCATION"
        value = "global"
      }
      env {
        name  = "AGENT_DAILY_BUDGET_USD"
        value = tostring(var.agent_daily_budget_usd)
      }
      env {
        name  = "NL_COMMAND_DAILY_BUDGET_USD"
        value = tostring(var.nl_command_daily_budget_usd)
      }
      env {
        name  = "BRAIN_MAX_RPM"
        value = tostring(var.brain_max_rpm_per_site)
      }
      env {
        name  = "MAX_CONCURRENT_BRAIN_CALLS"
        value = tostring(var.max_concurrent_brain_calls)
      }
      env {
        name  = "TRANSFERS_TOPIC"
        value = google_pubsub_topic.site_transfers.name
      }
      env {
        name  = "MODEL_ARMOR_TEMPLATE"
        value = google_model_armor_template.warehouse_orders.name
      }
      env {
        name  = "REQUIRE_PROXY_AUTH"
        value = "1"
      }
      env {
        name  = "ENABLE_RACK_LIFT_MINIGAME"
        value = var.enable_rack_lift_minigame ? "1" : "0"
      }
      env {
        name  = "ENABLE_DISPATCHERS_CALL"
        value = var.enable_dispatchers_call ? "1" : "0"
      }
      env {
        # /internal/transfer verifies the Pub/Sub push OIDC token was minted for this account.
        name  = "PUBSUB_PUSH_SERVICE_ACCOUNT"
        value = google_service_account.pubsub_push.email
      }
      env {
        name = "TICKET_HMAC_KEY"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.ticket_hmac_key.secret_id
            version = "latest"
          }
        }
      }
      env {
        name = "GEMINI_DECISIONS_API_KEY"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.gemini_decisions_api_key.secret_id
            version = "latest"
          }
        }
      }

      # Snapshot restore + Firestore/Pub/Sub init can take ~15-25s on a cold
      # instance; allow up to ~60s before the revision is marked unhealthy.
      startup_probe {
        period_seconds    = 5
        timeout_seconds   = 3
        failure_threshold = 12
        http_get {
          path = "/healthz"
        }
      }
    }
  }

  depends_on = [
    google_project_service.apis,
    google_secret_manager_secret_version.ticket_hmac_key,
    google_secret_manager_secret_iam_member.site_secret_accessor,
    google_secret_manager_secret_version.gemini_decisions_api_key,
    google_secret_manager_secret_iam_member.site_decisions_secret_accessor,
    google_project_iam_member.site_roles,
    google_pubsub_topic_iam_member.site_transfers_publisher,
    google_model_armor_template.warehouse_orders,
  ]
}

# Lobby Gateway Invoker IAM for Site Services (No public allUsers access on backend engines)
resource "google_cloud_run_v2_service_iam_member" "site_lobby_invoker" {
  for_each = google_cloud_run_v2_service.site
  project  = var.project_id
  location = var.region
  name     = each.value.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.lobby.email}"
}

# Pub/Sub push invoker binding removed: transfers are delivered by streaming pull (below), so
# nothing needs run.invoker as warehouse-pubsub-push. The /internal/transfer route still
# verifies push OIDC tokens if a push subscription is ever re-attached manually.

# Filtered PULL subscriptions per site. Push delivery woke every idle shard on each inbound
# transfer and kept its always-on-CPU instance billed; with streaming pull, a scaled-to-zero
# shard leaves transfers queued (7-day retention) and drains them when it next boots.
resource "google_pubsub_subscription" "site_transfer_push" {
  for_each = local.sites
  project  = var.project_id
  name     = "site-transfers-${each.key}${var.suffix}"
  topic    = google_pubsub_topic.site_transfers.name
  filter   = "attributes.toSite = \"${each.key}\""

  ack_deadline_seconds       = 30
  message_retention_duration = "604800s"

  # A sleeping shard may not pull for weeks; never let the subscription auto-expire.
  expiration_policy {
    ttl = ""
  }

  dead_letter_policy {
    dead_letter_topic     = google_pubsub_topic.site_transfers_dlq.id
    max_delivery_attempts = 10
  }

  retry_policy {
    minimum_backoff = "5s"
    maximum_backoff = "60s"
  }

  depends_on = [
    google_service_account_iam_member.pubsub_push_token_creator,
    google_pubsub_topic_iam_member.pubsub_dlq_publisher,
  ]
}

# Pub/Sub service agent can acknowledge dead-lettered messages on each push subscription.
resource "google_pubsub_subscription_iam_member" "pubsub_dlq_subscriber" {
  for_each     = google_pubsub_subscription.site_transfer_push
  project      = var.project_id
  subscription = each.value.name
  role         = "roles/pubsub.subscriber"
  member       = "serviceAccount:service-${data.google_project.current.number}@gcp-sa-pubsub.iam.gserviceaccount.com"
}

# Site runtime identity streams-pulls (and acks) its own transfer subscription only.
resource "google_pubsub_subscription_iam_member" "site_transfer_subscriber" {
  for_each     = google_pubsub_subscription.site_transfer_push
  project      = var.project_id
  subscription = each.value.name
  role         = "roles/pubsub.subscriber"
  member       = "serviceAccount:${google_service_account.site.email}"
}

# 8. Cloud Run v2 Service: Warehouse Lobby (Only Publicly Exposed Service)
resource "google_cloud_run_v2_service" "lobby" {
  project             = var.project_id
  name                = "warehouse-lobby${var.suffix}"
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_ALL"
  deletion_protection = false


  # Always serve the latest revision. Without this, an out-of-band `gcloud run services
  # update-traffic` (e.g. removing a tag) pins a named revision and later applies create
  # new revisions that silently receive no traffic.
  traffic {
    type    = "TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST"
    percent = 100
  }

  template {
    service_account                  = google_service_account.lobby.email
    timeout                          = "3600s"
    max_instance_request_concurrency = 300

    scaling {
      # Keep one warm lobby so a first visit doesn't pay a ~10 s cold start.
      min_instance_count = var.suffix == "-stg" ? 0 : 1
      max_instance_count = 2
    }

    containers {
      image = local.lobby_image

      resources {
        # Request-based CPU billing keeps 1 warm lobby in memory for ~$8-$10/mo;
        # open WebSocket proxy streams count as active requests so CPU stays
        # allocated whenever a player is connected.
        cpu_idle = true
        limits = {
          cpu    = "1"
          memory = "1Gi"
        }
      }

      env {
        name  = "GCP_PROJECT_ID"
        value = var.project_id
      }
      env {
        name  = "SUFFIX"
        value = var.suffix
      }
      env {
        name  = "RATE_LIMIT_PER_MIN"
        value = "1000"
      }
      env {
        name  = "MAX_WAREHOUSES"
        value = tostring(var.max_warehouses)
      }
      env {
        name  = "QUEUE_SCALE_THRESHOLD"
        value = tostring(var.queue_scale_threshold)
      }
      env {
        name = "GA_MEASUREMENT_ID"
        # Staging (-stg) stacks stay out of the prod GA4 property.
        value = var.suffix == "" ? var.ga_measurement_id : ""
      }
      env {
        name = "SITE_URLS_JSON"
        value = jsonencode({
          for k, svc in google_cloud_run_v2_service.site : k => svc.uri
        })
      }
      env {
        name = "TICKET_HMAC_KEY"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.ticket_hmac_key.secret_id
            version = "latest"
          }
        }
      }

      # Snapshot restore + Firestore/Pub/Sub init can take ~15-25s on a cold
      # instance; allow up to ~60s before the revision is marked unhealthy.
      startup_probe {
        period_seconds    = 5
        timeout_seconds   = 3
        failure_threshold = 12
        http_get {
          path = "/healthz"
        }
      }
    }
  }

  depends_on = [
    google_project_service.apis,
    google_secret_manager_secret_version.ticket_hmac_key,
    google_secret_manager_secret_iam_member.lobby_secret_accessor,
    google_project_iam_member.lobby_datastore,
  ]
}

resource "google_cloud_run_v2_service_iam_member" "lobby_public_invoker" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.lobby.name
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# 9. Optional Edge Cloud Armor Security Policy (when var.enable_edge_lb is true)
resource "google_compute_security_policy" "edge_throttle" {
  count       = var.enable_edge_lb ? 1 : 0
  project     = var.project_id
  name        = "warehouse-edge-throttle${var.suffix}"
  description = "Per-IP rate limiting on /api/* when edge LB is enabled"

  rule {
    action   = "throttle"
    priority = 1000
    match {
      expr {
        expression = "request.path.matches('^/api/.*')"
      }
    }
    rate_limit_options {
      conform_action = "allow"
      exceed_action  = "deny(429)"
      enforce_on_key = "IP"
      rate_limit_threshold {
        count        = 60
        interval_sec = 60
      }
    }
  }

  rule {
    action   = "allow"
    priority = 2147483647
    match {
      versioned_expr = "SRC_IPS_V1"
      config {
        src_ip_ranges = ["*"]
      }
    }
    description = "Default allow rule"
  }
}

# 10. Cloud Run v2 Job: loadtest-128 (112 protocol bots + 16 Gemini pilots)
resource "google_cloud_run_v2_job" "loadtest_128" {
  count    = var.enable_loadtest_job ? 1 : 0
  project  = var.project_id
  name     = "loadtest-128${var.suffix}"
  location = var.region

  template {
    task_count = 1
    template {
      service_account = google_service_account.loadtest.email
      timeout         = "1200s"
      max_retries     = 0

      containers {
        image = local.loadtest_image

        resources {
          limits = {
            cpu    = "2"
            memory = "2Gi"
          }
        }

        env {
          name  = "GCP_PROJECT_ID"
          value = var.project_id
        }
        env {
          name  = "LOBBY_URL"
          value = google_cloud_run_v2_service.lobby.uri
        }
        env {
          name  = "PROTOCOL_BOTS"
          value = "112"
        }
        env {
          name  = "PILOT_AGENTS"
          value = "16"
        }
        env {
          name  = "PILOT_BUDGET_USD"
          value = "1.5"
        }
        env {
          name  = "GEMINI_MODEL"
          value = "gemini-3.5-flash-lite"
        }
        env {
          name  = "GEMINI_LOCATION"
          value = "global"
        }
      }
    }
  }

  depends_on = [google_project_service.apis]
}

# ============================================================================
# Cost visibility: monthly budget alert (prod only)
# ============================================================================

# The Cloud Billing export (account-wide, every project) is configured outside this stack; see
# docs/operations.md "Cloud Billing Export & Cost Review". The budget is skipped when
# billing_account_id is unset.
resource "google_billing_budget" "monthly" {
  count           = var.suffix == "" && var.billing_account_id != "" ? 1 : 0
  billing_account = var.billing_account_id
  display_name    = "freightfloor monthly (${var.project_id})"

  budget_filter {
    projects               = ["projects/${data.google_project.current.number}"]
    credit_types_treatment = "INCLUDE_ALL_CREDITS"
  }

  amount {
    specified_amount {
      currency_code = "USD"
      units         = tostring(var.monthly_budget_usd)
    }
  }

  threshold_rules {
    threshold_percent = 0.5
  }
  threshold_rules {
    threshold_percent = 0.9
  }
  threshold_rules {
    threshold_percent = 1.0
  }
  threshold_rules {
    threshold_percent = 1.0
    spend_basis       = "FORECASTED_SPEND"
  }

  depends_on = [google_project_service.apis]
}
