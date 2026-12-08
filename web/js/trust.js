// The node the app reads from is trusted with nothing that changes what a
// user signs. Token realms, symbols and decimals come from config.js and the
// market contract's address from its realm path (address.js). These checks
// compare a node's answers with them, and with the shapes the app computes
// with: a malformed answer fails the read instead of reaching the page.
import { ChainError } from "./chain.js";

export const ADDRESS_RE = /^g1[02-9ac-hj-np-z]{38}$/;

const bad = (what) => new ChainError(`unexpected answer from the node (${what})`);
const uint = (v, what) => {
  if (typeof v !== "string" || !/^\d+$/.test(v)) throw bad(what);
};
const uintOrNull = (v, what) => v === null || uint(v, what);
const int = (v, what) => {
  if (!Number.isSafeInteger(v)) throw bad(what);
};
// A whole number of something (NFTs, seconds, ids), never negative.
const count = (v, what) => {
  if (!Number.isSafeInteger(v) || v < 0) throw bad(what);
};
// A moment or a duration in seconds that a date can still show.
const MAX_TIME = 8_640_000_000_000;
const time = (v, what) => {
  if (!Number.isSafeInteger(v) || v < 0 || v > MAX_TIME) throw bad(what);
};
const str = (v, what) => {
  if (typeof v !== "string") throw bad(what);
};
const bool = (v, what) => {
  if (typeof v !== "boolean") throw bad(what);
};
const obj = (v, what) => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw bad(what);
};

const MARKET_UINTS = ["supplied", "borrowed", "available", "collateralTotal", "utilization", "borrowApr", "supplyApr"];
const PARAM_UINTS = ["maxLtv", "lltv", "liquidationBonus", "closeFactor", "reserveFactor", "supplyCap", "borrowCap",
  "collateralCap", "rateBase", "rateSlope1", "rateSlope2", "rateKink"];
const ORACLE_STATUS = ["ok", "moving", "thin", "unavailable"];
const TOKEN_FIELDS = ["realm", "symbol", "decimals", "wrapsNative"];

// MarketsJSON checked and with the pinned tokens in place of the node's.
// A market whose tokens disagree with config.js, or are not in it, or (on a
// network that pins its market ids) whose id is not pinned to that pair,
// comes back with `untrusted` saying why; the app shows it but acts on none
// of it.
export function checkMarkets(net, list) {
  if (!Array.isArray(list)) throw bad("markets");
  const known = new Map(net.tokens.map((t) => [t.key, t]));
  const seen = new Set();
  return list.map((m) => {
    if (!m || typeof m !== "object") throw bad("market");
    int(m.id, "market id");
    if (m.id < 1 || seen.has(m.id)) throw bad("market id");
    seen.add(m.id);
    const at = `market ${m.id}`;
    // Times in seconds (liquidationsFrom: when withdrawals and liquidations
    // reopen after an unpause; now: the chain's clock), checked where given.
    for (const f of ["liquidationsFrom", "pausedAt", "unpausedAt", "lastUpdate", "now"]) if (m[f] !== undefined) time(m[f], `${at} ${f}`);
    if (m.positions !== undefined) count(m.positions, `${at} positions`);
    for (const f of MARKET_UINTS) uint(m[f], `${at} ${f}`);
    if (!m.params || typeof m.params !== "object") throw bad(`${at} params`);
    for (const f of PARAM_UINTS) uint(m.params[f], `${at} ${f}`);
    if (m.params.minDebt !== undefined) uint(m.params.minDebt, `${at} minDebt`);
    const o = m.oracle;
    if (!o || !ORACLE_STATUS.includes(o.status) || typeof o.pool !== "string") throw bad(`${at} oracle`);
    int(o.window, `${at} oracle window`);
    int(o.maxDeviation, `${at} oracle maxDeviation`);
    if (typeof o.minLiquidity !== "string" || !/^(\d+|0 \(off\))$/.test(o.minLiquidity)) throw bad(`${at} oracle minLiquidity`);
    if (o.status !== "unavailable" || o.price !== undefined) uint(o.price, `${at} oracle price`);
    for (const f of ["twapTick", "spotTick"]) if (o[f] !== undefined) int(o[f], `${at} oracle ${f}`);
    if (o.liquidity !== undefined) uint(o.liquidity, `${at} oracle liquidity`);
    if (o.reason !== undefined && typeof o.reason !== "string") throw bad(`${at} oracle reason`);
    if (typeof m.frozen !== "boolean" || typeof m.paused !== "boolean") throw bad(`${at} state`);

    const problems = [];
    const side = (name) => {
      const got = m[name];
      if (!got || typeof got.key !== "string") throw bad(`${at} ${name} token`);
      const want = known.get(got.key);
      if (want) {
        for (const f of TOKEN_FIELDS) {
          if (got[f] !== want[f]) problems.push(`the node gives ${want.symbol} ${f} ${JSON.stringify(got[f])}, this app has ${JSON.stringify(want[f])}`);
        }
        return want;
      }
      problems.push(`its ${name} token ${got.key} is not one this app knows`);
      // Shown only, never acted on.
      const decimals = Number.isSafeInteger(got.decimals) && got.decimals >= 0 && got.decimals <= 30 ? got.decimals : 0;
      return { key: got.key, realm: "", symbol: String(got.symbol ?? "?"), decimals, wrapsNative: false, unknown: true };
    };
    const loan = side("loan"), collateral = side("collateral");
    if (net.markets) {
      const want = Object.hasOwn(net.markets, String(m.id)) ? net.markets[m.id] : null;
      if (!want) {
        problems.push(`market ${m.id} is not one this app knows on ${net.name}`);
      } else if (m.loan.key !== want.loan.key || m.collateral.key !== want.collateral.key) {
        problems.push(`the node shows market ${m.id} lending ${loan.symbol} against ${collateral.symbol}, this app has it lending ${want.loan.symbol} against ${want.collateral.symbol}`);
      }
    }
    return { ...m, loan, collateral, untrusted: problems.join("; ") };
  });
}

// The timelock's action kinds (r/markets admin.gno).
const ACTION_KINDS = ["CreateMarket", "SetParams", "SetOracle", "SetFeeRecipient", "SetGuardian", "TransferOwnership", "SetDelay"];

// AdminJSON checked. The roles, the delay and the queue's shape must be
// right or the read fails; a queued action that is not what the realm writes
// comes back as { malformed: why, id } and is shown as such, never rendered.
// realmAddress is adminProblem's.
export function checkAdmin(a) {
  obj(a, "admin");
  for (const f of ["owner", "guardian"]) if (typeof a[f] !== "string" || !ADDRESS_RE.test(a[f])) throw bad(`admin ${f}`);
  if (a.pendingOwner !== undefined && a.pendingOwner !== "" && !ADDRESS_RE.test(a.pendingOwner)) throw bad("admin pendingOwner");
  time(a.delay, "admin delay");
  if (!Array.isArray(a.queue)) throw bad("admin queue");
  return { ...a, queue: a.queue.map(checkQueued) };
}

function checkQueued(x) {
  try {
    obj(x, "queued action");
    count(x.id, "queued action id");
    if (!ACTION_KINDS.includes(x.kind)) throw bad("queued action kind");
    str(x.summary, "queued action summary");
    if (x.impl !== undefined) str(x.impl, "queued action impl");
    for (const f of ["eta", "expires"]) time(x[f], `queued action ${f}`);
    if (x.queued !== undefined) time(x.queued, "queued action queued");
    return x;
  } catch (e) {
    return { malformed: e.message, id: Number.isSafeInteger(x?.id) && x.id >= 0 ? x.id : null };
  }
}

// What is wrong with AdminJSON's market contract address, or "". The app
// approves the address it derives itself; a different one here means the node
// or this copy of the app is not what it should be.
export function adminProblem(admin, spender) {
  if (!admin || typeof admin.realmAddress !== "string") return "the node gave no market contract address";
  if (admin.realmAddress !== spender) {
    return `the node reports the market contract at ${admin.realmAddress}, but its realm path gives ${spender}`;
  }
  return "";
}

// PositionJSON for `account`.
export function checkPosition(p, account) {
  if (!p || typeof p !== "object" || p.account !== account) throw bad("position");
  for (const f of ["supplied", "debt", "collateral"]) uint(p[f], `position ${f}`);
  for (const f of ["healthFactor", "liquidationPrice", "maxBorrow", "maxWithdrawCollateral"]) uintOrNull(p[f], `position ${f}`);
  if (typeof p.liquidatable !== "boolean") throw bad("position liquidatable");
  return p;
}

// WalletJSON as { [key]: { key, balance, allowance } }, known tokens only.
export function checkWallet(net, list) {
  if (!Array.isArray(list)) throw bad("wallet");
  const known = new Set(net.tokens.map((t) => t.key));
  const out = {};
  for (const t of list) {
    if (!t || typeof t.key !== "string") throw bad("wallet token");
    uint(t.balance, `${t.key} balance`);
    uint(t.allowance, `${t.key} allowance`);
    if (known.has(t.key)) out[t.key] = { key: t.key, balance: t.balance, allowance: t.allowance };
  }
  return out;
}

// One LiquidatableJSON page. Its cursor goes back into the next query, so it
// must be an address or "".
export function checkLiqPage(page) {
  if (!page || !Array.isArray(page.items) || typeof page.next !== "string") throw bad("liquidations");
  if (page.next !== "" && !ADDRESS_RE.test(page.next)) throw bad("liquidations cursor");
  if (typeof page.oracle !== "string" || typeof page.paused !== "boolean") throw bad("liquidations");
  for (const i of page.items) {
    if (!i || !ADDRESS_RE.test(i.account)) throw bad("borrower address");
    for (const f of ["debt", "collateral", "healthFactor"]) uint(i[f], `borrower ${f}`);
  }
  return page;
}

// ---------- governance (r/gov, r/founders) ----------

const PROPOSAL_KINDS = ["params", "list", "oracle", "fee", "freeze", "unfreeze", "unpause", "cancel", "guardian",
  "revoke-guardian", "owner", "delay", "weights", "rules"];
const PROPOSAL_STATUS = ["voting", "passed", "executed", "rejected", "expired"];
const bps = (v, what) => {
  count(v, what);
  if (v > 10000) throw bad(what);
};

// ConfigJSON checked, with the pinned token's symbol and decimals in place of
// the node's. `problem` says what disagrees with config.js (the token, the
// NFT realm) or with the address derived from the gov realm's path, or is
// "": the app signs nothing for governance while it is set.
export function checkGovConfig(net, c, govAddress) {
  obj(c, "governance config");
  bps(c.nftBps, "governance nftBps");
  bps(c.quorumBps, "governance quorumBps");
  time(c.votingPeriod, "governance votingPeriod");
  uint(c.proposalTokens, "governance proposalTokens");
  for (const f of ["token", "tokenSymbol", "address", "founders"]) str(c[f], `governance ${f}`);
  int(c.tokenDecimals, "governance tokenDecimals");
  const t = net.govToken, problems = [];
  if (!t) {
    problems.push(`this app pins no governance token on ${net.name}`);
  } else {
    if (c.token !== t.key) problems.push(`the node gives the governance token as ${c.token}, this app has ${t.key}`);
    else if (c.tokenSymbol !== t.symbol || c.tokenDecimals !== t.decimals) {
      problems.push(`the node gives ${t.symbol} as ${JSON.stringify(c.tokenSymbol)} with ${c.tokenDecimals} decimals, this app has ${t.decimals}`);
    }
  }
  if (!govAddress) problems.push("this app could not derive the governance address");
  else if (c.address !== govAddress) problems.push(`the node reports governance at ${c.address}, but its realm path gives ${govAddress}`);
  if (net.founders && c.founders !== net.founders) problems.push(`the node gives the NFT realm as ${c.founders}, this app has ${net.founders}`);
  return { ...c, tokenSymbol: t ? t.symbol : "?", tokenDecimals: t ? t.decimals : 0, problem: problems.join("; ") };
}

// VoterJSON for `account`.
export function checkVoter(v, account) {
  obj(v, "voter");
  if (v.address !== account) throw bad("voter");
  uint(v.locked, "voter locked");
  time(v.since, "voter since");
  time(v.until, "voter until");
  count(v.nfts, "voter nfts");
  bool(v.canPropose, "voter canPropose");
  return v;
}

// Founding NFT HolderJSON for `account`.
export function checkHolder(h, account) {
  obj(h, "NFT holder");
  if (h.address !== account) throw bad("NFT holder");
  count(h.claimable, "NFT claimable");
  if (!Array.isArray(h.ids) || !h.ids.every((i) => Number.isSafeInteger(i) && i >= 0)) throw bad("NFT ids");
  bool(h.sealed, "NFT sealed");
  return h;
}

const PROPOSAL_PARAMS = ["maxLtv", "lltv", "liquidationBonus", "closeFactor", "reserveFactor", "supplyCap", "borrowCap",
  "collateralCap", "rateBase", "rateSlope1", "rateSlope2", "rateKink"];
const riskArgs = (p) => {
  obj(p, "proposal params");
  for (const f of PROPOSAL_PARAMS) uint(p[f], `proposal ${f}`);
};
const marketArg = (a) => count(a.market, "proposal market");
// What each kind's args hold (argsJSON in r/gov views.gno).
const ARGS = {
  params: (a) => { marketArg(a); riskArgs(a.params); },
  list: (a) => {
    for (const f of ["loan", "collateral", "pool", "minLiquidity", "feeRecipient"]) str(a[f], `proposal ${f}`);
    time(a.window, "proposal window");
    int(a.maxDeviation, "proposal maxDeviation");
    riskArgs(a.params);
  },
  oracle: (a) => {
    marketArg(a);
    for (const f of ["pool", "minLiquidity"]) str(a[f], `proposal ${f}`);
    time(a.window, "proposal window");
    int(a.maxDeviation, "proposal maxDeviation");
  },
  fee: (a) => { marketArg(a); str(a.recipient, "proposal recipient"); },
  freeze: marketArg, unfreeze: marketArg, unpause: marketArg,
  cancel: (a) => count(a.action, "proposal action"),
  guardian: (a) => str(a.address, "proposal address"),
  owner: (a) => str(a.address, "proposal address"),
  "revoke-guardian": () => {},
  delay: (a) => time(a.seconds, "proposal seconds"),
  weights: (a) => bps(a.nftBps, "proposal nftBps"),
  rules: (a) => { bps(a.quorumBps, "proposal quorumBps"); uint(a.proposalTokens, "proposal proposalTokens"); time(a.votingPeriod, "proposal votingPeriod"); },
};

// One proposal (ProposalJSON, or an item of ProposalsJSON), or
// { malformed: why, id } when it is not what the realm writes: the app then
// says so instead of rendering it.
export function checkProposal(p) {
  try {
    obj(p, "proposal");
    count(p.id, "proposal id");
    if (!PROPOSAL_KINDS.includes(p.kind)) throw bad("proposal kind");
    if (!PROPOSAL_STATUS.includes(p.status)) throw bad("proposal status");
    for (const f of ["title", "proposer", "result"]) str(p[f], `proposal ${f}`);
    for (const f of ["super", "passing"]) bool(p[f], `proposal ${f}`);
    time(p.start, "proposal start");
    time(p.end, "proposal end");
    count(p.nftSupply, "proposal nftSupply");
    uint(p.tokLocked, "proposal tokLocked");
    bps(p.nftBps, "proposal nftBps");
    bps(p.quorumBps, "proposal quorumBps");
    obj(p.nft, "proposal nft");
    obj(p.tok, "proposal tok");
    obj(p.weighted, "proposal weighted");
    for (const f of ["yes", "no", "abstain"]) {
      count(p.nft[f], `proposal nft ${f}`);
      uint(p.tok[f], `proposal tok ${f}`);
      count(p.weighted[f], `proposal weighted ${f}`);
    }
    count(p.weighted.scale, "proposal weighted scale");
    if (p.weighted.scale < 1) throw bad("proposal weighted scale");
    obj(p.args, "proposal args");
    ARGS[p.kind](p.args);
    if (p.voter !== undefined) {
      obj(p.voter, "proposal voter");
      count(p.voter.nfts, "proposal voter nfts");
      uint(p.voter.tokens, "proposal voter tokens");
      bool(p.voter.voted, "proposal voter voted");
    }
    return p;
  } catch (e) {
    return { malformed: e.message, id: Number.isSafeInteger(p?.id) && p.id >= 0 ? p.id : null };
  }
}

// ProposalsJSON: the list must be a list; each item is checked on its own.
export function checkProposals(list) {
  if (!Array.isArray(list)) throw bad("proposals");
  return list.map(checkProposal);
}
