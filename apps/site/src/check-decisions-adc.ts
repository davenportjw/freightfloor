/**
 * On-demand & scheduled Vertex AI ADC health probe for `gemini-decision-2`
 * (`npm run brain:check-adc -w @warehouse/site`).
 *
 * Verifies Google Cloud Application Default Credentials connectivity against Vertex AI
 * (`POST /v1beta1/projects/{project}/locations/global/decisions`) for `gemini-decision-2`.
 * Exits 0 when ADC is active and 1 when ADC is unavailable or disabled.
 */
import { GEMINI_DECISION_MODEL } from '@warehouse/protocol';
import { probeDecisionsAdcSupport } from './brain.js';

async function main() {
  const res = await probeDecisionsAdcSupport();
  console.log(JSON.stringify(res, null, 2));
  if (res.supported) {
    console.log(
      `\n✅ Vertex AI Decisions ADC IS ACTIVE (${res.mode})! @warehouse/site uses Google Cloud ADC natively for ${GEMINI_DECISION_MODEL} (GEMINI_DECISIONS_API_KEY remains only an optional hot fallback).`,
    );
  } else {
    console.error(
      `\n❌ Vertex AI Decisions ADC check failed for ${GEMINI_DECISION_MODEL}: ${res.detail}`,
    );
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('ADC check failed:', err);
  process.exitCode = 1;
});
