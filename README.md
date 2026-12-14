# MoveProof

**Why did it move? Ask, and get proof.**

MoveProof is an AI agent for Solana markets. You ask a plain question, such as "why did TWO move today?", "what is moving on Solana in the last hour, and is it real?" or "is the move in PENGUIN broad across pools or just one pool?". The agent plans its own research, calls live CoinGecko onchain data and Solana RPC in a tool loop, and answers with a short evidence brief.

Every number in the brief is a claim tied to an exact field of an exact tool call, like `c3.largest_rise.pct`. Before you see the brief, a self-check written in plain code (not the model) resolves every reference, compares every value and checks that every number in the headline and answer is backed. Anything that fails goes back to the agent to fix. A Watch panel then re-runs the cited calls on demand or every 5 minutes, without the model, and flags facts that changed.

It is evidence, not advice: MoveProof never says buy or sell and never predicts prices.

Built for the CoinGecko × Superteam **Long Tail** hackathon, **AI Agents** track. Everything here was built from 14 Dec 2026.

![Home](docs/home.png)

![Evidence brief with the agent trace](docs/brief.png)

## What the agent does

1. **Plan.** The model reads the question and picks tools, often several in parallel.
2. **Gather.** Nine tools, each returning compact, rounded JSON:

   | Tool | Data | What it measures |
   | --- | --- | --- |
   | `list_movers` | CoinGecko trending pools, megafilter, new pools | Pools moving now, filtered by liquidity |
   | `find_pools` | CoinGecko pool search | Resolves a name or symbol to its pools |
   | `pool_snapshot` | CoinGecko pool | Price change m5 to h24, volume, buys, sells, buyers, sellers, liquidity, FDV, volume to liquidity |
   | `price_path` | CoinGecko pool OHLCV (5 minute or 1 hour) | Largest rise and largest drop, when, and volume during the move versus a normal candle |
   | `trade_flow` | CoinGecko pool trades | Buy share of USD volume, unique wallets, top wallet and top 3 wallet share, largest trade, coverage |
   | `token_pools` | CoinGecko token pools | Breadth: how many pools moved the same way, lead pool volume share, DEXes |
   | `token_context` | CoinGecko token and token info | Name, categories, market cap or FDV, liquidity |
   | `market_backdrop` | CoinGecko SOL pools and onchain categories | Whether SOL or the wider market moved too |
   | `chain_activity` | **Solana RPC** getSignaturesForAddress | Onchain transactions per minute and failed share on the pool account |

3. **Brief.** The agent calls `submit_brief` with a headline, a short answer, one verdict (volume-backed move, thin-liquidity move, concentrated flow, broad across pools, market-wide move, no clear driver), claims and limits.
4. **Self-check.** [src/verify.js](src/verify.js) resolves every `ref`, checks the value (exact, or equal at the claim's precision), checks the sentence states it, and checks every number in the headline and answer belongs to a verified claim. Failures go back to the model, up to two revisions.
5. **Watch.** `POST /api/recheck/:id` re-runs the cited tool calls and reports then, now and the change for every claim.

The full tool trace, with each raw result one click away, and every API request are shown in the UI.

![Watch: rechecking the evidence](docs/watch.png)

## How CoinGecko API is used

CoinGecko's onchain API is the agent's whole view of the market. Endpoints, all on network `solana`:

- `/onchain/networks/solana/trending_pools` (5m, 1h, 24h), `/onchain/pools/megafilter` (sorted by 1h change, liquidity floor) and `/onchain/networks/solana/new_pools` for movers
- `/onchain/search/pools` to resolve names and symbols
- `/onchain/networks/solana/pools/{pool}` for the snapshot
- `/onchain/networks/solana/pools/{pool}/ohlcv/minute` and `/ohlcv/hour` for the price path
- `/onchain/networks/solana/pools/{pool}/trades` for trade flow
- `/onchain/networks/solana/tokens/{token}/pools` for breadth, and for SOL's own deepest pool
- `/onchain/networks/solana/tokens/{token}` and `/tokens/{token}/info` for context
- `/onchain/categories` for the category backdrop

The key stays on the server and is sent only as a request header. Every request is listed in the API calls panel. Data is attributed as "Data by CoinGecko API" in the app.

## How Solana is used

`chain_activity` calls Solana RPC `getSignaturesForAddress` on the pool account and measures onchain transactions per minute and the failed share, with counts for the last 5 and 15 minutes when covered. The agent uses it to confirm on chain that an activity burst is real, and to compare it with CoinGecko's swap counts (onchain activity on a pool also includes failed and non-swap transactions). It is read only: no wallet connection, no signing, no keys held.

## Run it

Requires Node 20 or newer.

```bash
git clone https://github.com/ethochain-rgb/moveproof && cd moveproof
npm install
cp .env.example .env   # add COINGECKO_API_KEY and LLM_API_KEY
npm start              # http://localhost:3000
```

The LLM client is OpenAI-compatible and provider agnostic ([src/llm.js](src/llm.js)). It detects the provider from the key (xAI `xai-`, OpenAI `sk-`, Google AI Studio `AIza` or `AQ.`), picks a tool-capable default model that the key can see from the provider's `/models` list, and accepts `LLM_BASE_URL` and `LLM_MODEL` for any other OpenAI-compatible provider.

Useful scripts:

```bash
npm run tool -- pool_snapshot '{"pool":"<pool address>"}'   # run one tool, no model needed
npm run eval -- "Why did BONK move today?"                  # run the agent and print measured stats
npm test                                                    # self-check tests with deliberately broken briefs
```

Deploy on Render with [render.yaml](render.yaml): set `COINGECKO_API_KEY` and `LLM_API_KEY` as environment variables. `/healthz` is the health check.

### API

- `GET /api/ask?q=...` streams agent events as Server-Sent Events: run, thinking, tool_start, tool_end, selfcheck, done
- `GET /api/run/:id` returns a finished run with its trace, calls, stats and brief
- `POST /api/recheck/:id` re-runs the evidence behind a brief
- `GET /api/config`, `GET /healthz`

## Measured results

Measured on live data on 14 Dec 2026 between 22:20 and 22:50 UTC, with a Google AI Studio key (gemini-3.8-flash, then gemini-3.5-flash once the first model's free daily quota ran out). Raw runs are produced by `npm run eval`.

- 7 questions finished end to end: why did TWO, Punch and BONK move, what is moving in the last hour (twice), and is the move in Punch broad.
- Tool calls per question: median 8, range 7 to 16. Model turns: median 4, range 3 to 6. Each run used 1 or 2 Solana RPC calls.
- Time per question: median 143 s, range 44 to 223 s. Tools took 2 to 4 s of that; the rest was the model on a free tier key.
- 69 claims in the 7 final briefs, all verified. On no draft did the model cite a wrong value or a made-up field.
- The self-check sent first drafts back in 2 of the 7 runs, for numbers in the prose that no claim backed. Most of those flags were the "24" in "24-hour", which was a false positive in the checker and is fixed and covered by a test.
- 6 more runs failed on the model side: 5 on the free tier's 20 requests per model per day limit (HTTP 429) and 1 on HTTP 503. The client now falls back to the next model when one's quota is spent.

## Limits

- Evidence, not advice. No buy or sell calls and no price predictions.
- Trade flow uses the latest 300 trades per pool, which can cover only minutes on a busy pool. The tool reports its coverage and the agent is told to say so.
- On very busy pools 1000 signatures cover only a minute or two, so onchain counts are a short sample.
- It explains moves from market data. News and posts off chain are outside what it can see.
- The self-check proves each number matches its source. It cannot prove the agent's reading of those numbers is right, so the claims and the raw results stay visible.
- Wallets are anonymised. Runs are kept in memory only.

## License

MIT. Data by [CoinGecko API](https://www.coingecko.com/en/api).
