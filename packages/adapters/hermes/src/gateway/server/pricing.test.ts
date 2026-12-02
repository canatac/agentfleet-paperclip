import { describe, expect, it } from "vitest";
import { mapFinalResultForTest, parsePricing, priceUsage } from "./execute.js";

// AgentFleet #995: Mistral behind Hermes as a custom provider reports tokens
// but no cost; the prices of the agent (adapterConfig.pricing) give it.
const MISTRAL_MEDIUM = { inputUsdPerMTok: 1.5, cachedInputUsdPerMTok: 0.15, outputUsdPerMTok: 7.5 };

function completed(payload: Record<string, unknown>, pricing: unknown) {
  return mapFinalResultForTest({
    terminal: { status: "completed", runId: "run-1", payload, output: "done" } as never,
    outputChunks: [],
    sessionKey: null,
    strategy: "issue",
    pricing: parsePricing(pricing),
  });
}

describe("hermes_gateway pricing (#995)", () => {
  it("reads the prices from an object or a JSON string, cached input defaulting to input", () => {
    expect(parsePricing(MISTRAL_MEDIUM)).toEqual(MISTRAL_MEDIUM);
    expect(parsePricing(JSON.stringify(MISTRAL_MEDIUM))).toEqual(MISTRAL_MEDIUM);
    expect(parsePricing({ inputUsdPerMTok: "1.5", outputUsdPerMTok: 7.5 })).toEqual({
      inputUsdPerMTok: 1.5,
      cachedInputUsdPerMTok: 1.5,
      outputUsdPerMTok: 7.5,
    });
  });

  it("refuses incomplete or invalid prices: nothing is priced", () => {
    expect(parsePricing(undefined)).toBeNull();
    expect(parsePricing({ inputUsdPerMTok: 1.5 })).toBeNull();
    expect(parsePricing({ inputUsdPerMTok: -1, outputUsdPerMTok: 7.5 })).toBeNull();
    expect(parsePricing("not json")).toBeNull();
  });

  it("prices input, cached input and output tokens per million", () => {
    expect(priceUsage({ inputTokens: 1_000_000, outputTokens: 0 }, MISTRAL_MEDIUM)).toBe(1.5);
    expect(priceUsage({ inputTokens: 0, outputTokens: 1_000_000 }, MISTRAL_MEDIUM)).toBe(7.5);
    expect(priceUsage({ inputTokens: 0, cachedInputTokens: 1_000_000, outputTokens: 0 }, MISTRAL_MEDIUM)).toBe(0.15);
    // A sprint wake of backend-dev: 447 336 input, 9 720 output tokens.
    expect(priceUsage({ inputTokens: 447_336, outputTokens: 9_720 }, MISTRAL_MEDIUM)).toBe(0.743904);
    expect(priceUsage(undefined, MISTRAL_MEDIUM)).toBeNull();
    expect(priceUsage({ inputTokens: 3, outputTokens: 2 }, null)).toBeNull();
  });

  it("gives the run a cost when Hermes reports tokens but no cost", () => {
    const result = completed({ status: "completed", output: "done", usage: { input_tokens: 200_000, output_tokens: 4_000 } }, MISTRAL_MEDIUM);
    expect(result.costUsd).toBe(0.33);
    expect(result.resultJson).toMatchObject({ cost_usd: 0.33, cost_source: "adapter_pricing" });
  });

  it("keeps the cost Hermes reports", () => {
    const result = completed(
      { status: "completed", output: "done", usage: { input_tokens: 200_000, output_tokens: 4_000 }, cost_usd: 0.12 },
      MISTRAL_MEDIUM,
    );
    expect(result.costUsd).toBe(0.12);
    expect(result.resultJson).toMatchObject({ cost_source: "hermes" });
  });

  it("changes nothing without prices", () => {
    const result = completed({ status: "completed", output: "done", usage: { input_tokens: 3, output_tokens: 2 } }, undefined);
    expect(result.costUsd).toBeUndefined();
    expect(result.resultJson).toMatchObject({ cost_usd: null, cost_source: null });
  });
});
