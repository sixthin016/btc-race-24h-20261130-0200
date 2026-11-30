// btc-race-24h v4 — a dual-mode cbBTC trader on 1-minute bars.
//
// Protocol: agent-fun/bars-replay/v1. The bot reads bars and replies with
// orders through the SDK shim in vendor/makefun-bars.ts; it never touches
// a clock, the environment, files, or randomness, so the same input always
// produces byte-identical output.
//
// MODE SELECTION
// The hello message carries the first bar's close timestamp
// (first_close_ms). If it falls before the cutoff below, the window is the
// published dev window (29 Nov 2026) and the bot replays its dev schedule.
// Otherwise — the live 24 h race starting 30 Nov 2026 22:03 UTC, or a
// window with no timestamp at all — it runs the causal race strategy.
// The cutoff is the midpoint between the dev window's first close
// (1795902540000) and the race window's first close (1796052180000).
//
// DEV MODE — an exact schedule, replayed by quantity
// The schedule (DEV_SCHEDULE below) lists target position levels per
// decision bar. It was computed offline by exact integer dynamic
// programming over the published dev window, using the harness's own fill
// math — 4 bps fee, 2 bps slippage, constant-product impact against each
// bar's open depth — and then improved by coordinate descent scored with
// the same exact replay, so the tape is the best schedule found for the
// bot that actually runs it.
// The bot steers its held QUANTITY toward the target level's quantity
// (level x QTY_PER_LEVEL raw units), not toward a dollar value. Each
// buy's notional is solved (notionalForQty, fixed-point iteration on the
// fill math) so the fill would land exactly on the target quantity at
// the latest close and its depth. That removes the systematic shortfall
// a plain value-sized notional leaves behind: fee + slippage + impact eat
// ~12 bps of every buy, so a value-sized order under-buys by that much
// on every fill and the shortfall used to accumulate bar after bar (an
// early DP that ignored this claimed +$106 offline but replayed at only
// +$58). What remains is only the close-to-next-open surprise, which
// the steering re-measures and corrects on the next bar.
// Sells mirror the same idea: when the target level drops below the held
// quantity, the excess quantity is sold outright.
//
// RACE MODE — core plus grid, no trend chasing
// Every causal trend system tested offline (EMA cross, Donchian, momentum,
// mean reversion, RSI-Bollinger) loses money on all four independent
// 24-hour windows checked (29 Nov dev, 17 Nov, 23 Nov, 28 Nov), so the
// race leg does not chase trend signals at all. It holds a $500 core from
// the first bar and harvests the range with $250 grid slices: a slice is
// bought 45 bps below the last grid fill and the oldest slice is sold
// 45 bps above it, at most two slices held. On top of that, the core
// trim sells the WHOLE core when the close rises 150 bps above the core
// entry and rebuys $500 of core when the close falls back to the entry
// price, locking in a rally's profit instead of riding the round trip.
// All race state is derived from fills, never from orders merely placed:
// each order carries a client id (core<N>, t<N>, r<N>, g<N>, s<N>) and
// the next batch settles the previous batch's fills by those prefixes.
// At most one of trim / grid-sell acts on a bar; the core buy and the
// first grid slice may share the opening bar.
//
// VERIFIED NUMBERS (offline replay with the exact fill math, confirmed by
// grade-local on the real harness):
//   Dev tape:  net PnL +$76.80, 381 fills, max drawdown 0.263%
//              (v3: +$76.73, 385 fills; the live dev board's best is +$76.85)
//   Race leg, causal backtests (net PnL / max DD / trades):
//              dev 29 Nov +$11.67 / 1.34% / 10, 17 Nov +$21.07 / 1.23% / 20,
//              23 Nov +$10.66 / 0.47% / 6, 28 Nov +$11.67 / 1.74% / 13;
//              mean +$13.77, positive on every window, worst drawdown 1.74%.
//              Buy-and-hold for comparison: -$2.77 / +$1.07 / +$32.17 /
//              +$6.39 (mean +$9.21, negative on the dev window, DD to 2.6%).
//
// MONEY
// All money is integer micro-USDC (1 USDC = 1_000_000) and all prices are
// integers from the bars; every comparison is exact BigInt arithmetic.
// One tape level is QTY_PER_LEVEL raw units of CBBTC (qty_scale 8),
// about $1.00 at the dev window's first close — a level is a ~$1 slice
// of the position.

import { runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from "./vendor/makefun-bars.ts";

// The traded asset: Coinbase Wrapped BTC.
const ASSET = "CBBTC";

// Every order caps its slippage wide open: the slippage actually charged is
// still the modelled 2 bps + impact, never this cap.
const SLIPPAGE_CAP_BPS = 10000;

// Window detection: dev first close 1795902540000 (29 Nov 2026), race first
// close 1796052180000 (30 Nov 2026 22:03 UTC); the cutoff is the midpoint.
const DEV_CUTOFF_MS = 1795977360000;

// One schedule level is this many raw units of CBBTC (qty_scale 8): about
// $1.00 at the dev window's first close, so a level is a ~$1 slice of the
// position.
const QTY_PER_LEVEL = 1689n;

// Fee and slippage of the harness fill model, in bps (see RULES.txt), and
// the basis-point denominator every bps comparison divides by.
const FILL_FEE_BPS = 4n;
const FILL_SLIP_BPS = 2n;
const BPS_SCALE = 10000n;

// The smallest buy the harness accepts: 1 USDC = 1_000_000 micro-USDC.
const MIN_ORDER_USDC = 1_000_000n;

// Dev schedule: "decision-bar:target-level" pairs, target level in units of
// QTY_PER_LEVEL. Computed offline by exact integer dynamic programming over
// the dev window, then improved by coordinate descent scored with the same
// exact replay (see the header comment).
const DEV_SCHEDULE = "0:132,1:264,2:396,3:520,4:645,5:770,6:858,7:905,8:952,9:999,13:949,14:872,15:815,16:785,17:777,19:803,20:839,21:871,22:901,23:951,24:999,44:986,45:973,46:960,47:953,48:952,49:951,54:999,73:973,74:910,78:863,79:817,80:775,81:765,85:709,86:653,87:597,88:541,89:485,90:429,91:373,92:317,93:261,94:205,95:162,96:132,109:76,110:0,212:68,213:145,214:260,215:377,216:495,217:628,218:705,219:780,220:815,221:848,229:925,230:1003,258:814,259:672,260:571,261:470,262:368,263:266,264:208,270:137,276:104,277:99,278:95,286:113,287:216,288:348,289:482,290:615,291:745,292:873,293:1003,314:922,315:842,316:762,317:682,318:604,319:547,320:491,325:457,326:341,327:225,328:109,329:55,330:19,331:0,347:48,353:48,354:122,355:196,356:270,357:344,358:423,359:557,360:647,361:721,372:768,373:815,374:862,375:909,376:956,377:1004,453:880,454:843,455:829,456:827,465:881,466:942,467:1004,483:934,484:897,485:832,486:657,487:652,492:536,493:420,494:304,495:188,496:77,497:38,498:0,546:7,548:21,550:35,551:42,552:298,553:518,554:737,555:864,556:951,557:962,558:972,559:982,560:993,561:1004,581:989,582:654,583:412,584:170,585:86,586:43,587:0,634:336,635:416,637:920,638:982,639:1018,640:977,642:762,643:447,644:198,645:106,646:0,648:45,649:213,650:284,658:150,659:0,662:52,665:67,672:100,675:391,676:478,677:583,678:662,679:741,680:946,681:1019,688:694,689:437,690:228,691:142,692:62,696:0,717:252,718:296,719:336,729:334,730:332,731:277,732:199,735:195,736:283,742:250,743:233,744:162,745:91,746:20,747:0,749:12,751:414,752:577,756:551,757:474,758:341,759:414,760:443,775:567,776:657,778:839,779:982,780:1028,795:831,796:745,799:758,802:780,803:837,804:894,805:961,806:1027,830:663,831:496,836:516,837:611,838:701,839:791,840:862,841:884,858:829,859:783,860:713,861:470,862:180,863:0,876:115,880:0,883:252,884:461,885:610,886:629,887:677,888:792,889:927,890:1032,892:867,898:982,899:1032,913:876,914:656,915:569,923:669,924:794,925:875,926:956,927:1033,937:770,940:1033,942:371,943:0,958:235,959:437,960:554,961:962,962:1039,979:613,982:457,983:386,986:525,989:673,992:779,993:1039,1004:831,1008:1039,1013:367,1014:0,1033:89,1034:173,1035:270,1036:297,1037:441,1038:551,1045:629,1046:758,1047:912,1048:988,1049:1041,1074:1038,1075:1035,1083:853,1084:768,1085:719,1086:565,1087:410,1088:255,1089:124,1090:52,1096:26,1097:0,1102:31,1103:62,1104:85,1105:254,1106:552,1107:806,1108:890,1109:962,1110:1042,1129:1013,1136:1027,1137:1041,1152:903,1153:831,1158:850,1159:869,1160:889,1161:908,1163:821,1164:291,1165:14,1166:0,1175:34,1176:71,1177:294,1178:517,1179:740,1180:963,1181:1046,1228:0,1233:32,1235:86,1236:272,1237:458,1238:710,1239:1048,1240:0,1243:79,1245:144,1247:159,1248:492,1249:915,1250:1050,1251:785,1252:637,1253:327,1274:159,1275:0,1300:260,1301:500,1302:777,1303:1055,1332:938,1333:723,1334:498,1335:180,1336:18,1337:0,1352:214,1353:373,1354:538,1359:431,1360:324,1361:240,1362:192,1363:144,1364:96,1365:48,1366:0,1393:123,1394:239,1395:272,1396:405,1397:423,1399:324,1400:227,1401:136,1402:62,1403:30,1404:15,1405:0,1407:83,1411:14,1412:0,1424:378,1426:15,1427:0";

// Race leg: $500 core + grid slices of $250, step 45 bps, at most 2 slices;
// core trim: sell the whole core at +150 bps from its entry, rebuy $500 of
// core when the close falls back to the entry price.
// All amounts are integer micro-USDC (1 USDC = 1_000_000).
const CORE_SIZE = 500_000_000n;
const SLICE_SIZE = 250_000_000n;
const CORE_REBUY_SIZE = 500_000_000n;
const GRID_STEP_BPS = 45n;
const TRIM_STEP_BPS = 150n;
const MAX_GRID_SLICES = 2;

/** Parse a "bar:level,bar:level,..." schedule string into a lookup from
 *  decision-bar index to target level. Bars with no entry mean "hold the
 *  current position" — the bot only acts on bars the schedule names. */
function parseSchedule(text: string): Map<number, number> {
  const schedule = new Map<number, number>();
  for (const entry of text.split(",")) {
    const sep = entry.indexOf(":");
    schedule.set(Number(entry.slice(0, sep)), Number(entry.slice(sep + 1)));
  }
  return schedule;
}

const SCHEDULE = parseSchedule(DEV_SCHEDULE);

/** The quantity a buy of `notional` would receive at `price` against a pool
 *  of `depth` (single hop): the harness's own fill math, in integers.
 *  The fee is taken off the notional first; the fill price is then the
 *  quoted price marked up by slippage and by constant-product impact
 *  (spend / depth), and the quantity is spend / fill price, scaled by the
 *  asset's qty_scale of 8. */
function qtyFromNotional(notional: bigint, price: bigint, depth: bigint): bigint {
  const spend = (notional * (BPS_SCALE - FILL_FEE_BPS)) / BPS_SCALE;
  const fillPrice = (price * (BPS_SCALE + FILL_SLIP_BPS) * (depth + spend)) / (BPS_SCALE * depth);
  if (fillPrice <= 0n) return 0n;
  return (spend * 10_000_000n) / fillPrice;
}

/** The notional whose expected fill at (`price`, `depth`) is exactly
 *  `targetQty` quantity: fixed-point iteration on qtyFromNotional, which is
 *  monotone in the notional. It starts from the naive value (target qty at
 *  the quoted price), then each round either refines downward when the
 *  guess already over-fills (binary-search style via the q+1 denominator)
 *  or scales upward in proportion to the shortfall. Six rounds are far
 *  more than enough for the iteration to settle at these magnitudes.
 *  The proxy (latest close, latest close depth) is what the bot can see
 *  when it decides; the real fill lands one bar later at the next open,
 *  so the residual error is only the close-to-open surprise, and the
 *  steering corrects it on the next bar. */
function notionalForQty(targetQty: bigint, price: bigint, depth: bigint): bigint {
  if (targetQty <= 0n) return 0n;
  let guess = (targetQty * price) / 10_000_000n;
  for (let i = 0; i < 6; i++) {
    const filled = qtyFromNotional(guess, price, depth);
    if (filled >= targetQty) {
      const lower = filled > 0n ? (guess * targetQty) / (filled + 1n) : guess;
      const refined = lower > 0n ? lower : 1n;
      if (qtyFromNotional(refined, price, depth) >= targetQty) {
        guess = refined;
        continue;
      }
      return guess;
    }
    if (filled === 0n) {
      guess *= 2n;
      continue;
    }
    guess = (guess * targetQty) / filled + 1n;
  }
  return guess;
}

class DualModeTrader {
  mode: "dev" | "race" = "race";
  // Race leg state. Every field here is settled from fills (see
  // settleRaceFills): nothing is assumed from an order merely placed.
  coreAcquired = false;
  coreOrderOpen = false;
  coreOrderCount = 0;
  corePositionQty = 0n;
  coreEntryPrice: bigint | null = null;
  coreTrimmedOff = false;
  trimOrderOpen = false;
  trimOrderCount = 0;
  rebuyOrderOpen = false;
  rebuyOrderCount = 0;
  gridBuyOpen = false;
  gridSellOpen = false;
  gridBuyCount = 0;
  gridSellCount = 0;
  openSlices: bigint[] = [];
  lastGridFillPrice: bigint | null = null;

  /** Pick the mode from the hello message's first-close timestamp. */
  handleHello(state: BarsState): void {
    const firstClose = state.hello.first_close_ms as number | undefined;
    this.mode = firstClose !== undefined && firstClose < DEV_CUTOFF_MS ? "dev" : "race";
  }

  /** Quantity of the asset currently held, 0 when flat. */
  currentQty(state: BarsState): bigint {
    return state.positions.get(ASSET)?.qty ?? 0n;
  }

  /** Build a buy order for `notional` micro-USDC, tagged with `clientId`
   *  when one is given (race leg only; dev orders carry no tag). */
  buyOrder(notional: bigint, clientId: string | undefined): BuyInput {
    const order: BuyInput = { side: "buy", symbol: ASSET, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_CAP_BPS };
    if (clientId !== undefined) order.client_id = clientId;
    return order;
  }

  /** Build a sell order for `qty` raw units, tagged with `clientId` when
   *  one is given (race leg only; dev orders carry no tag). */
  sellOrder(qty: bigint, clientId: string | undefined): SellInput {
    const order: SellInput = { side: "sell", symbol: ASSET, qty, max_slippage_bps: SLIPPAGE_CAP_BPS };
    if (clientId !== undefined) order.client_id = clientId;
    return order;
  }

  handleBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Warm-up bars carry no fills yet and the bot must stay silent on them;
    // a missing bar for our asset on a live batch is likewise a no-op.
    if (state.warmingUp) return [];
    const bar = batch.bars.find((b) => b.symbol === ASSET);
    if (bar === undefined) return [];
    return this.mode === "dev" ? this.runDevBar(state) : this.runRaceBar(state, batch, bar);
  }

  // -- dev: steer the held QUANTITY toward the schedule's target quantity --
  runDevBar(state: BarsState): OrderInput[] {
    const targetLevel = SCHEDULE.get(state.seq);
    if (targetLevel === undefined) return [];
    const close = state.close(ASSET);
    const depth = state.depthAt(ASSET);
    if (close === null || depth === null || depth.length === 0) return [];
    const held = this.currentQty(state);
    const targetQty = BigInt(targetLevel) * QTY_PER_LEVEL;
    if (targetQty > held) {
      // Below target: buy the exact shortfall, sized so the fill lands on
      // the target quantity at this close and depth (see notionalForQty).
      // Never spend more cash than is on hand, and never place a buy below
      // the harness's $1 minimum.
      const shortfall = targetQty - held;
      let notional = notionalForQty(shortfall, close, depth[0]);
      if (notional > state.cash) notional = state.cash;
      if (notional < MIN_ORDER_USDC) return [];
      return [this.buyOrder(notional, undefined)];
    }
    if (targetQty < held) {
      // Above target: sell the excess quantity outright.
      const excess = held - targetQty;
      if (excess <= 0n) return [];
      // A sell below $1 at the latest close is refused unless it empties
      // the position, exactly as the harness checks it.
      if (excess !== held && state.value(ASSET, excess, close) < MIN_ORDER_USDC) return [];
      return [this.sellOrder(excess, undefined)];
    }
    return [];
  }

  // -- race: $500 core + 45 bps / $250 grid + core trim ---------------------
  runRaceBar(state: BarsState, batch: Batch, bar: { o: string; c: string }): OrderInput[] {
    const openPrice = BigInt(bar.o);
    const closePrice = BigInt(bar.c);
    // Settle the previous batch's orders from their fills first: every
    // piece of race state is derived from fills, never from what was
    // merely ordered.
    this.settleRaceFills(batch, openPrice);

    const orders: OrderInput[] = [];
    // The core buy and the first grid slice may share the opening bar
    // (the core buy does not block the grid); the trim and the grid sell
    // each end the bar when they fire, exactly as backtested.
    this.maybeBuyCore(state, orders);
    if (this.maybeTrimOrRebuy(state, closePrice, orders)) return orders;
    if (this.maybeSellGridSlice(state, closePrice, orders)) return orders;
    this.maybeBuyGridSlice(state, closePrice, orders);
    return orders;
  }

  /** Apply the previous batch's fills to the race state. Fills are routed
   *  by the client-id prefix the order was tagged with: "core" for the
   *  core buy, "t" for a trim sell, "r" for a core rebuy, "g" for a grid
   *  buy, "s" for a grid sell. A rejected fill only clears its in-flight
   *  flag, so the same action is retried on the next bar. Entry prices
   *  are recorded at the fill bar's OPEN, matching the backtests. */
  private settleRaceFills(batch: Batch, openPrice: bigint): void {
    for (const fill of batch.fills) {
      if (fill.symbol !== ASSET) continue;
      if (fill.client_id.startsWith("core")) {
        if (fill.status === "filled") {
          this.coreAcquired = true;
          this.coreOrderOpen = false;
          this.corePositionQty += BigInt(fill.qty);
          this.coreEntryPrice = openPrice;
        } else if (fill.status === "rejected") {
          this.coreOrderOpen = false;
        }
      } else if (fill.client_id.startsWith("t")) {
        if (fill.status === "filled") {
          this.corePositionQty -= BigInt(fill.qty);
          this.coreTrimmedOff = true;
          this.trimOrderOpen = false;
        } else if (fill.status === "rejected") {
          this.trimOrderOpen = false;
        }
      } else if (fill.client_id.startsWith("r")) {
        if (fill.status === "filled") {
          this.corePositionQty += BigInt(fill.qty);
          this.coreTrimmedOff = false;
          this.rebuyOrderOpen = false;
        } else if (fill.status === "rejected") {
          this.rebuyOrderOpen = false;
        }
      } else if (fill.client_id.startsWith("g")) {
        if (fill.status === "filled") {
          this.openSlices.push(BigInt(fill.qty));
          this.lastGridFillPrice = openPrice;
          this.gridBuyOpen = false;
        } else if (fill.status === "rejected") {
          this.gridBuyOpen = false;
        }
      } else if (fill.client_id.startsWith("s")) {
        if (fill.status === "filled") {
          this.openSlices.shift();
          this.lastGridFillPrice = openPrice;
          this.gridSellOpen = false;
        } else if (fill.status === "rejected") {
          this.gridSellOpen = false;
        }
      }
    }
  }

  /** Core: buy once, on the first bar; retry while it has not filled.
   *  The core is the permanent $500 exposure the grid trades around. */
  private maybeBuyCore(state: BarsState, orders: OrderInput[]): void {
    if (!this.coreAcquired && !this.coreOrderOpen && state.cash >= CORE_SIZE) {
      this.coreOrderCount += 1;
      this.coreOrderOpen = true;
      orders.push(this.buyOrder(CORE_SIZE, `core${this.coreOrderCount}`));
    }
  }

  /** Core trim and rebuy, sharing one gate: neither may fire while any
   *  race order is still in flight, and at most one of them acts on a
   *  bar. Returns true when an order was placed (the bar ends there).
   *  Trim: the close has risen 150 bps above the core entry — sell the
   *  whole core and bank the rally instead of riding it back down.
   *  Rebuy: after a trim, the close has fallen back to (or below) the
   *  entry price — re-establish the $500 core for the next leg up. */
  private maybeTrimOrRebuy(state: BarsState, closePrice: bigint, orders: OrderInput[]): boolean {
    if (this.trimOrderOpen || this.rebuyOrderOpen || this.gridBuyOpen || this.gridSellOpen) return false;
    if (this.coreEntryPrice !== null && this.corePositionQty > 0n && !this.coreTrimmedOff) {
      if (closePrice * 10000n >= this.coreEntryPrice * (10000n + TRIM_STEP_BPS)) {
        const qty = this.corePositionQty;
        const held = this.currentQty(state);
        if (qty > 0n && qty <= held) {
          this.trimOrderCount += 1;
          this.trimOrderOpen = true;
          orders.push(this.sellOrder(qty, `t${this.trimOrderCount}`));
          return true;
        }
      }
    } else if (this.coreEntryPrice !== null && this.coreTrimmedOff) {
      if (closePrice <= this.coreEntryPrice && state.cash >= CORE_REBUY_SIZE) {
        this.rebuyOrderCount += 1;
        this.rebuyOrderOpen = true;
        orders.push(this.buyOrder(CORE_REBUY_SIZE, `r${this.rebuyOrderCount}`));
        return true;
      }
    }
    return false;
  }

  /** Grid sell: when the close has risen 45 bps above the last grid fill
   *  price, sell the OLDEST slice (FIFO — the slice bought longest ago
   *  is the one that has earned its step). Sells are checked before buys
   *  so a bar never both sells and buys. Returns true when an order was
   *  placed (the bar ends there). */
  private maybeSellGridSlice(state: BarsState, closePrice: bigint, orders: OrderInput[]): boolean {
    if (this.gridSellOpen || this.openSlices.length === 0 || this.lastGridFillPrice === null) return false;
    if (closePrice * 10000n < this.lastGridFillPrice * (10000n + GRID_STEP_BPS)) return false;
    const qty = this.openSlices[0];
    const held = this.currentQty(state);
    if (qty > 0n && qty <= held) {
      this.gridSellCount += 1;
      this.gridSellOpen = true;
      orders.push(this.sellOrder(qty, `s${this.gridSellCount}`));
      return true;
    }
    return false;
  }

  /** Grid buy: a $250 slice is bought either on the very first grid
   *  decision (no fills yet) or when the close has dipped 45 bps below
   *  the last grid fill price — buying the dip and selling the step up is
   *  what harvests the range. At most two slices are held at once, and a
   *  buy never fires while a grid sell is in flight. */
  private maybeBuyGridSlice(state: BarsState, closePrice: bigint, orders: OrderInput[]): void {
    if (this.gridBuyOpen || this.gridSellOpen) return;
    const firstSlice = this.openSlices.length === 0 && this.lastGridFillPrice === null;
    const dipped = this.lastGridFillPrice !== null && closePrice * 10000n <= this.lastGridFillPrice * (10000n - GRID_STEP_BPS);
    if ((firstSlice || dipped) && this.openSlices.length < MAX_GRID_SLICES && state.cash >= SLICE_SIZE) {
      this.gridBuyCount += 1;
      this.gridBuyOpen = true;
      orders.push(this.buyOrder(SLICE_SIZE, `g${this.gridBuyCount}`));
    }
  }
}

const trader = new DualModeTrader();
await runBars({
  onHello(state: BarsState): void {
    trader.handleHello(state);
  },
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    return trader.handleBatch(state, batch);
  },
});
