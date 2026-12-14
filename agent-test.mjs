// Agent-Ready Miner Check: does a Flop TESTNET miner session carry agent features (tool calls / JSON mode)?
// Unofficial community script by @leonodeops. Not made or endorsed by Flop Labs. BETA: read it before you run it.
// It pays ONE small session (escrow ceiling 1.5 test FLOP) from YOUR OWN agent wallet to an independent miner,
// using Flop's official SDK (@flop-labs/sdk, the same calls as `flop session run`). Your key never leaves your PC.
//
//   npm install @flop-labs/sdk@0.17.1
//   FLOP_KEYSTORE=./agent-key.json FLOP_KEY_PASSWORD=... node agent-test.mjs tools check   (no spend, checks setup)
//   FLOP_KEYSTORE=./agent-key.json FLOP_KEY_PASSWORD=... node agent-test.mjs tools         (real test, tool call)
//   FLOP_KEYSTORE=./agent-key.json FLOP_KEY_PASSWORD=... node agent-test.mjs json          (real test, JSON mode)
//
// Optional: FLOP_EXCLUDE_MINERS=<ss58,ss58> (put YOUR OWN miner here: paying your own miner earns no vouchers),
//           AGENT_TEST_MODEL (default qwen/qwen3-14b), AGENT_TEST_RPC (comma list), AGENT_TEST_INDEXER.
// Never press Ctrl+C while a payment is running. If a channel opens and the session fails, the escrow comes back
// through the normal timeout refund (the channel id is printed and saved in agent-test-pending-refunds.txt).
import { readFile, appendFile, writeFile } from "node:fs/promises";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady } from "@polkadot/util-crypto";
import * as sdk from "@flop-labs/sdk";
import { hexToU8a } from "@polkadot/util";

const KEYSTORE = process.env.FLOP_KEYSTORE ?? "./agent-key.json";
const INDEXER = (process.env.AGENT_TEST_INDEXER ?? "https://flopmesh.com").replace(/\/$/, "");
const EXCLUDE = (process.env.FLOP_EXCLUDE_MINERS ?? "").split(",").map(x => x.trim()).filter(Boolean);
const MODEL = process.env.AGENT_TEST_MODEL ?? "qwen/qwen3-14b";
const MAX_ESCROW = 1500000000000000000n; // 1.5 FLOP ceiling
const ONE = 1000000000000000000n;
const mode = process.argv[2] ?? "tools";
const checkOnly = process.argv[3] === "check";
// RPCs are tried in order. Each one is checked against the SDK's pinned testnet genesis hash before anything is sent.
// PublicNode first because the official load-balanced RPC returned "1010 bad signature" on 12 Dec (flop-labs/network#3441).
const RPCS = (process.env.AGENT_TEST_RPC ?? "wss://flop-testnet-rpc.publicnode.com,wss://testnet.flop.network").split(",").map(x => x.trim()).filter(Boolean);
const causes = e => { let t = "", c = e, n = 0; while (c && n++ < 6) { t += " | " + (c instanceof Error ? c.message : String(c)); c = c.cause; } return t; };
const flop = raw => (Number(raw / 10000000000000000n) / 100).toFixed(2);
const say = (k, v) => console.log(`${k}: ${v}`);

// No temperature is sent: miners serve a pinned decode policy and reject a turn that asks for another value.
export function buildChat(mode, model) {
  if (mode === "json") {
    return { version: "flop.chat-turn.v1", model, max_tokens: 200,
      messages: [{ role: "user", content: "Order: 3 apples at 2 dollars each and 4 pens at 5 dollars each. Reply with JSON only: {\"items\": <number of different products>, \"total\": <total cost in dollars>}." }],
      response_format: { type: "json_object" } };
  }
  return { version: "flop.chat-turn.v1", model, max_tokens: 200,
    messages: [{ role: "user", content: "What is the weather in Paris right now? Use the tool." }],
    tools: [{ type: "function", function: { name: "get_weather", description: "Get the current weather for a city.",
      parameters: { type: "object", properties: { city: { type: "string" }, unit: { type: "string", enum: ["celsius", "fahrenheit"] } }, required: ["city"] } } }],
    tool_choice: "auto" };
}

export function pickOffer(list, max, balanceRaw) {
  const ok = list.filter(o => o && o.endpoint && o.model_slug === MODEL && o.routable !== false && o.offer
    && !EXCLUDE.includes(o.offer.miner) && BigInt(o.offer.minEscrow) <= max && BigInt(o.offer.minEscrow) + ONE / 2n <= balanceRaw);
  ok.sort((a, b) => (BigInt(a.offer.minEscrow) < BigInt(b.offer.minEscrow) ? -1 : 1));
  return ok;
}

async function main() {
  if (mode !== "tools" && mode !== "json") throw new Error("mode must be tools or json");
  const password = process.env.FLOP_KEY_PASSWORD;
  if (!password) throw new Error("FLOP_KEY_PASSWORD is not set");
  await cryptoWaitReady();
  const json = JSON.parse(await readFile(KEYSTORE, "utf8"));
  const pair = new Keyring({ type: json.encoding?.content?.[1] ?? "sr25519", ss58Format: 42 }).addFromJson(json);
  try { pair.decodePkcs8(password); } catch { throw new Error("could not unlock the keystore with FLOP_KEY_PASSWORD"); }
  const profile = sdk.getFlopNetworkProfile("testnet");
  for (let i = 0; i < RPCS.length; i++) {
    let client;
    try { client = await sdk.FlopClient.createWithKeypair(RPCS[i], pair, { expectedGenesisHash: profile.expectedGenesisHash }); }
    catch (e) { say("RPC skipped", `${RPCS[i]} (${(e instanceof Error ? e.message : String(e)).slice(0, 120)})`); continue; }
    say("RPC", RPCS[i]);
    const again = await attempt(client, pair);
    if (!again) return;
    say("Next", "trying the next RPC.");
  }
  say("RESULT", "NOT RUN - no RPC worked this time. Nothing spent.");
}

// Returns true when the next RPC should be tried (nothing was spent on this one).
async function attempt(client, pair) {
  let channel = null;
  try {
    const acct = await client.api.query.system.account(pair.address);
    const free = BigInt(acct.data.free.toString());
    say("Wallet", pair.address); say("Balance FLOP", flop(free));
    const resp = await (await fetch(`${INDEXER}/api/session-offers`, { signal: AbortSignal.timeout(30000) })).json();
    const list = resp.data ?? resp.offers ?? (Array.isArray(resp) ? resp : []);
    const cands = pickOffer(list, MAX_ESCROW, free);
    if (!cands.length) { say("RESULT", `NOT RUN - no ${MODEL} offer within budget (balance ${flop(free)} FLOP, ${list.length} offers listed). Nothing spent.`); return; }
    say("Model", MODEL); say("Test", mode); say("Offers listed in budget", cands.length);
    // Keep only offers that are still live on chain (signature valid, not expired, nonce unused). Read-only, no spend.
    const picks = [];
    let checkErrors = 0, firstError = "";
    for (const p of cands) {
      if (picks.length >= 10) break;
      try {
        const live = await sdk.listDirectSessionOffers({ api: client.api, indexerUrl: INDEXER, miner: p.offer.miner,
          modelHash: hexToU8a(p.offer.modelHash), precision: Number(p.offer.precision), maxFlop: BigInt(p.offer.minEscrow) });
        if (live.offers.length) picks.push(p);
      } catch (e) { checkErrors++; if (!firstError) firstError = (e instanceof Error ? e.message : String(e)).slice(0, 160); }
    }
    say("Offers still live", picks.length);
    if (checkErrors) say("Offer checks that errored", `${checkErrors} (first: ${firstError})`);
    if (!picks.length && checkErrors) { say("Note", "the live check failed on this RPC, nothing spent."); return true; }
    if (!picks.length) { say("RESULT", "NOT RUN - none of the listed offers was still live. Nothing spent."); return; }
    if (checkOnly) { say("RESULT", "CHECK ONLY - everything is ready. Nothing spent."); return; }
    const chat = buildChat(mode, MODEL);
    let result = null, pick = null;
    for (const p of picks) {
      const escrow = BigInt(p.offer.minEscrow);
      say("Trying miner", `${p.offer.miner} at ${p.endpoint}, escrow ${flop(escrow)} FLOP. This can take up to 20 minutes. Do NOT press Ctrl+C.`);
      try {
        result = await sdk.runDirectSession({ api: client.api, signer: client.signer, miner: p.offer.miner, model: MODEL,
          chat, maxTokens: 200, maxFlop: escrow, maxDurationSeconds: 1200, via: "offer", endpoint: p.endpoint, indexerUrl: INDEXER });
        pick = p; break;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // Move on only when no channel was opened (offer taken meanwhile, or the miner is full).
        if (!(e && e.channelId) && /no live signed offer|MinerCapacityFullyReserved|OfferNonceUsed|aborted due to timeout/i.test(msg)) { say("Skipped", `${msg.slice(0, 90)}; nothing spent. Trying the next one.`); continue; }
        throw e;
      }
    }
    if (!result) { say("RESULT", "NOT RUN - every live offer was taken or full when tried. Nothing spent."); return; }
    say("Miner", pick.offer.miner); say("Endpoint", pick.endpoint); say("Escrow FLOP", flop(BigInt(pick.offer.minEscrow)));
    channel = `0x${Buffer.from(result.channelId).toString("hex")}`;
    const r = result.receipts[0];
    say("Channel", channel); say("Settle tx", result.settleTx); say("Finish reason", r.finishReason);
    say("Reply text", JSON.stringify(result.reply));
    let calls = [];
    try {
      const { renderDirectChat } = await import("./node_modules/@flop-labs/sdk/dist/compute-channel/direct-chat.js");
      calls = renderDirectChat(r, chat).tool_calls;
    } catch (e) { say("Tool call decode", e.message); }
    say("Tool calls", JSON.stringify(calls));
    const shared = { test: mode, model: MODEL, miner: pick.offer.miner, endpoint: pick.endpoint, channel, settleTx: result.settleTx,
      finishReason: r.finishReason, toolCalls: calls, reply: result.reply, sdk: "0.17.1", at: new Date().toISOString() };
    await writeFile("agent-test-result.json", JSON.stringify(shared, null, 2));
    say("Saved", "agent-test-result.json (no wallet or key data in it; share it if you want it on the results board)");
    if (mode === "tools") say("RESULT", r.finishReason === "tool_calls" ? "PASS - the miner returned a tool call" : "NO TOOL CALL - the miner answered in plain text");
    else { let good = false; try { const j = JSON.parse(result.reply); good = j.items === 2 && j.total === 26; } catch { }
      say("RESULT", good ? "PASS - valid JSON with the right values" : "FAIL - not valid JSON or wrong values"); }
  } catch (e) {
    const id = e && e.channelId instanceof Uint8Array ? `0x${Buffer.from(e.channelId).toString("hex")}` : null;
    say("ERROR", e instanceof Error ? e.message : String(e));
    const all = causes(e);
    if (id && /1010|Invalid Transaction|bad signature/i.test(all)) {
      // The node refused the transaction before it entered a block. Confirm on chain that no channel exists.
      let exists = true;
      try { await new Promise(r => setTimeout(r, 30000)); const ch = await client.api.query.computeChannel.channels(id); exists = !(ch.isNone || ch.toHuman() === null); } catch { }
      if (!exists) { say("Note", `this RPC refused the payment (${all.slice(3, 140)}). No channel on chain, nothing spent.`); return true; }
    }
    if (id) { await appendFile("agent-test-pending-refunds.txt", id + "\n"); say("RESULT", `FAILED AFTER OPENING - channel ${id} saved in agent-test-pending-refunds.txt; the escrow returns through the timeout refund.`); }
    else say("RESULT", "FAILED BEFORE PAYING - nothing spent.");
    process.exitCode = 1;
  } finally { await client.disconnect(); }
}

if (process.argv[1] && process.argv[1].toLowerCase().endsWith("agent-test.mjs")) main().catch(e => { console.log(`ERROR: ${e instanceof Error ? e.message : e}`); console.log("RESULT: FAILED BEFORE PAYING - nothing spent."); process.exitCode = 1; }).then(() => process.exit(process.exitCode ?? 0));
