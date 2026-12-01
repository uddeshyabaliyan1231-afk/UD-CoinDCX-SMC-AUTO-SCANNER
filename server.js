
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const axios = require("axios");
const path = require("path");

const app = express();

const PORT = process.env.PORT || 3000;
const SCAN_INTERVAL = 60 * 1000;
const CONCURRENCY = 6;
const CANDLE_RESOLUTION = "5";
const CANDLE_DURATION = 300000;

const API = "https://api.coindcx.com";
const PUBLIC_API = "https://public.coindcx.com";

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const http = axios.create({
  timeout: 12000,
  headers: {
    "User-Agent": "UD-CoinDCX-SMC-Auto-Scanner/1.0"
  }
});

// =====================================
// GLOBAL STATE
// =====================================

let isScanning = false;
let scanTimer = null;
let nextScanAt = null;

let signals = [];
let seenSignals = new Set();

let scanStatus = {
  running: false,
  lastScan: null,
  totalPairs: 0,
  scanned: 0,
  errors: 0,
  signalCount: 0,
  duration: 0,
  message: "Starting scanner"
};

// =====================================
// UTILITIES
// =====================================

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function num(value) {
  const result = Number(value);
  return Number.isFinite(result) ? result : 0;
}

function average(values) {
  if (!values.length) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function normalizeCandles(response) {
  let data = response;

  if (response && Array.isArray(response.data)) {
    data = response.data;
  }

  if (!Array.isArray(data)) return [];

  return data.map(c => {
    let time = num(
      c.time ??
      c.open_time ??
      c.timestamp ??
      c.t
    );

    if (time < 1e12) time *= 1000;

    return {
      time,
      open: num(c.open ?? c.o),
      high: num(c.high ?? c.h),
      low: num(c.low ?? c.l),
      close: num(c.close ?? c.c),
      volume: num(c.volume ?? c.v)
    };
  })
  .filter(c =>
    c.time > 0 &&
    c.open > 0 &&
    c.high > 0 &&
    c.low > 0 &&
    c.close > 0 &&
    c.high >= c.low
  )
  .sort((a, b) => a.time - b.time);
}

// =====================================
// COINDCX FUTURES PAIRS
// =====================================

async function getPairs() {
  const url =
    API +
    "/exchange/v1/derivatives/futures/data/active_instruments?margin_currency_short_name[]=USDT";

  const response = await http.get(url);

  const data = response.data;

  if (!Array.isArray(data)) {
    throw new Error("CoinDCX pair response is invalid");
  }

  return [...new Set(
    data
      .map(item =>
        typeof item === "string" ? item : item.pair
      )
      .filter(pair =>
        typeof pair === "string" &&
        pair.endsWith("_USDT")
      )
  )];
}

// =====================================
// FETCH FUTURES CANDLES
// =====================================

async function getCandles(pair) {
  const now = Math.floor(Date.now() / 1000);

  const params = {
    pair,
    from: now - 120 * 300,
    to: now,
    resolution: CANDLE_RESOLUTION,
    pcode: "f"
  };

  let lastError;

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await http.get(
        PUBLIC_API + "/market_data/candlesticks",
        { params }
      );

      if (
        response.data &&
        response.data.s &&
        response.data.s !== "ok"
      ) {
        throw new Error("Candlestick API returned an error");
      }

      return normalizeCandles(response.data);

    } catch (error) {
      lastError = error;

      if (
        error.response &&
        error.response.status !== 429 &&
        error.response.status < 500
      ) {
        break;
      }

      await sleep(attempt * 700);
    }
  }

  throw lastError || new Error("Candle fetch failed");
}

// =====================================
// CLOSED CANDLES ONLY
// =====================================

function getClosedCandles(raw) {
  const now = Date.now();

  return raw.filter(c =>
    c.time + CANDLE_DURATION <= now
  );
}

// =====================================
// MARKET STRUCTURE - SWING POINTS
// =====================================

function findPivots(candles, left = 3, right = 3) {
  const highs = [];
  const lows = [];

  for (
    let i = left;
    i < candles.length - right;
    i++
  ) {
    let isHigh = true;
    let isLow = true;

    for (let j = 1; j <= left; j++) {
      if (candles[i].high <= candles[i-j].high) {
        isHigh = false;
      }

      if (candles[i].low >= candles[i-j].low) {
        isLow = false;
      }
    }

    for (let j = 1; j <= right; j++) {
      if (candles[i].high <= candles[i+j].high) {
        isHigh = false;
      }

      if (candles[i].low >= candles[i+j].low) {
        isLow = false;
      }
    }

    if (isHigh) {
      highs.push({
        index: i,
        price: candles[i].high
      });
    }

    if (isLow) {
      lows.push({
        index: i,
        price: candles[i].low
      });
    }
  }

  return { highs, lows };
}

// =====================================
// HH HL / LL LH STRUCTURE
// =====================================

function getTrend(pivots) {
  const highs = pivots.highs.slice(-2);
  const lows = pivots.lows.slice(-2);

  if (highs.length < 2 || lows.length < 2) {
    return "UNKNOWN";
  }

  const bullish =
    highs[1].price > highs[0].price &&
    lows[1].price > lows[0].price;

  const bearish =
    highs[1].price < highs[0].price &&
    lows[1].price < lows[0].price;

  if (bullish) return "BULLISH";
  if (bearish) return "BEARISH";

  return "SIDEWAYS";
}

// =====================================
// LIQUIDITY SWEEP
// =====================================

function findSweeps(candles) {
  const n = candles.length;

  const start = Math.max(12, n - 18);

  let bullish = null;
  let bearish = null;

  for (let i = start; i < n - 2; i++) {
    const previous = candles.slice(i - 12, i);
    const c = candles[i];

    if (!previous.length) continue;

    const previousLow = Math.min(
      ...previous.map(x => x.low)
    );

    const previousHigh = Math.max(
      ...previous.map(x => x.high)
    );

    // SSL sweep
    if (
      c.low < previousLow &&
      c.close > previousLow
    ) {
      bullish = {
        index: i,
        price: c.low,
        level: previousLow
      };
    }

    // BSL sweep
    if (
      c.high > previousHigh &&
      c.close < previousHigh
    ) {
      bearish = {
        index: i,
        price: c.high,
        level: previousHigh
      };
    }
  }

  return { bullish, bearish };
}

// =====================================
// DISPLACEMENT DETECTION
// =====================================

function isDisplacement(candles, index, side) {
  if (index < 12) return false;

  const candle = candles[index];

  const body = Math.abs(
    candle.close - candle.open
  );

  const range = candle.high - candle.low;

  if (!range || !body) return false;

  const previous = candles.slice(
    index - 10,
    index
  );

  const avgBody = average(
    previous.map(c =>
      Math.abs(c.close - c.open)
    )
  );

  if (!avgBody) return false;

  const strongBody = body >= avgBody * 1.3;
  const bodyRatio = body / range >= 0.55;

  const directional =
    side === "BUY"
      ? candle.close > candle.open
      : candle.close < candle.open;

  return strongBody && bodyRatio && directional;
}

// =====================================
// CHOCH / BOS
// =====================================

function findStructureBreak(
  candles,
  pivots,
  sweep,
  side
) {
  if (!sweep) return null;

  const previousHighs = pivots.highs.filter(
    p => p.index < sweep.index
  );

  const previousLows = pivots.lows.filter(
    p => p.index < sweep.index
  );

  const lastHigh = previousHighs.at(-1);
  const lastLow = previousLows.at(-1);

  if (side === "BUY" && !lastHigh) return null;
  if (side === "SELL" && !lastLow) return null;

  for (
    let i = sweep.index + 1;
    i < candles.length - 1;
    i++
  ) {
    const candle = candles[i];

    if (
      side === "BUY" &&
      candle.close > lastHigh.price &&
      isDisplacement(candles, i, "BUY")
    ) {
      return {
        index: i,
        level: lastHigh.price,
        type: "BULLISH MSS/BOS"
      };
    }

    if (
      side === "SELL" &&
      candle.close < lastLow.price &&
      isDisplacement(candles, i, "SELL")
    ) {
      return {
        index: i,
        level: lastLow.price,
        type: "BEARISH MSS/BOS"
      };
    }
  }

  return null;
}

// =====================================
// FVG DETECTION
// =====================================

function findFVGs(candles, side, startIndex) {
  const result = [];

  for (
    let i = Math.max(2, startIndex - 1);
    i < candles.length - 1;
    i++
  ) {
    const first = candles[i - 2];
    const third = candles[i];

    if (side === "BUY") {
      if (third.low > first.high) {
        result.push({
          type: "BULLISH FVG",
          bottom: first.high,
          top: third.low,
          index: i,
          time: third.time
        });
      }
    }

    if (side === "SELL") {
      if (third.high < first.low) {
        result.push({
          type: "BEARISH FVG",
          bottom: third.high,
          top: first.low,
          index: i,
          time: third.time
        });
      }
    }
  }

  return result;
}

// =====================================
// STRONG REJECTION CANDLE
// =====================================

function isStrongRejection(candles, index, side) {
  if (index < 1) return false;

  const c = candles[index];
  const previous = candles[index - 1];

  const body = Math.abs(c.close - c.open);
  const range = c.high - c.low;

  if (!range || !body) return false;

  const upperWick =
    c.high - Math.max(c.open, c.close);

  const lowerWick =
    Math.min(c.open, c.close) - c.low;

  const closePosition =
    (c.close - c.low) / range;

  const bodyRatio = body / range;

  const bullishWick =
    c.close > c.open &&
    lowerWick >= body * 1.2 &&
    closePosition >= 0.60;

  const bearishWick =
    c.close < c.open &&
    upperWick >= body * 1.2 &&
    closePosition <= 0.40;

  const bullishEngulfing =
    c.close > c.open &&
    previous.close < previous.open &&
    c.close >= previous.open &&
    c.open <= previous.close;

  const bearishEngulfing =
    c.close < c.open &&
    previous.close > previous.open &&
    c.close <= previous.open &&
    c.open >= previous.close;

  const bullishStrongClose =
    c.close > c.open &&
    bodyRatio >= 0.70 &&
    closePosition >= 0.80;

  const bearishStrongClose =
    c.close < c.open &&
    bodyRatio >= 0.70 &&
    closePosition <= 0.20;

  if (side === "BUY") {
    return (
      bullishWick ||
      bullishEngulfing ||
      bullishStrongClose
    );
  }

  return (
    bearishWick ||
    bearishEngulfing ||
    bearishStrongClose
  );
}

// =====================================
// FVG RETEST
// =====================================

function findRetestedFVG(candles, fvgs, side) {
  const lastIndex = candles.length - 1;
  const last = candles[lastIndex];

  for (const fvg of fvgs.slice().reverse()) {
    // FVG must be formed before rejection candle
    if (lastIndex <= fvg.index) continue;

    // Ignore old FVGs
    if (lastIndex - fvg.index > 12) continue;

    const touched =
      last.low <= fvg.top &&
      last.high >= fvg.bottom;

    if (!touched) continue;

    if (
      side === "BUY" &&
      last.close < fvg.bottom
    ) continue;

    if (
      side === "SELL" &&
      last.close > fvg.top
    ) continue;

    if (
      isStrongRejection(candles, lastIndex, side)
    ) {
      return fvg;
    }
  }

  return null;
}

// =====================================
// COMPLETE SMC ANALYSIS
// =====================================

function analyseSMC(pair, rawCandles) {
  const candles = getClosedCandles(rawCandles);

  if (candles.length < 60) return null;

  const lastIndex = candles.length - 1;
  const last = candles[lastIndex];

  const pivots = findPivots(candles);

  const sweeps = findSweeps(candles);

  const candidates = [];

  for (const side of ["BUY", "SELL"]) {
    const sweep =
      side === "BUY"
        ? sweeps.bullish
        : sweeps.bearish;

    if (!sweep) continue;

    const structure = findStructureBreak(
      candles,
      pivots,
      sweep,
      side
    );

    if (!structure) continue;

    const fvgs = findFVGs(
      candles,
      side,
      structure.index
    );

    const fvg = findRetestedFVG(
      candles,
      fvgs,
      side
    );

    if (!fvg) continue;

    const entry = last.close;

    const stopLoss = side === "BUY"
      ? sweep.price * 0.999
      : sweep.price * 1.001;

    const risk = Math.abs(entry - stopLoss);

    if (
      !risk ||
      entry <= 0 ||
      stopLoss <= 0
    ) continue;

    const target = side === "BUY"
      ? entry + risk * 2
      : entry - risk * 2;

    if (target <= 0) continue;

    candidates.push({
      pair,
      side,
      entry: Number(entry.toPrecision(10)),
      stopLoss: Number(stopLoss.toPrecision(10)),
      target: Number(target.toPrecision(10)),
      riskReward: "1:2",

      structure: structure.type,

      marketStructure: getTrend(pivots),

      liquidity: side === "BUY"
        ? "SELL SIDE LIQUIDITY SWEEP"
        : "BUY SIDE LIQUIDITY SWEEP",

      sweepPrice: sweep.price,

      fvg: {
        type: fvg.type,
        bottom: Number(fvg.bottom.toPrecision(10)),
        top: Number(fvg.top.toPrecision(10))
      },

      confirmation: "FVG + STRONG REJECTION",

      candleTime: last.time
    });
  }

  if (!candidates.length) return null;

  candidates.sort(
    (a, b) => b.candleTime - a.candleTime
  );

  return candidates[0];
}

// =====================================
// TELEGRAM NOTIFICATIONS
// =====================================

async function sendTelegram(signal) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!token || !chatId) {
    return {
      sent: false,
      reason: "Telegram credentials missing"
    };
  }

  const emoji =
    signal.side === "BUY" ? "🟢" : "🔴";

  const message = `
${emoji} SMC ${signal.side} SIGNAL

Coin: ${signal.pair}
Exchange: CoinDCX Futures
Timeframe: 5 Minutes

Entry: ${signal.entry}
Stop Loss: ${signal.stopLoss}
Target: ${signal.target}

Risk Reward: ${signal.riskReward}

Liquidity: ${signal.liquidity}
Structure: ${signal.structure}

FVG: ${signal.fvg.bottom} - ${signal.fvg.top}

Confirmation:
FVG + Strong Rejection Candle

Scanner: UD CoinDCX SMC Auto Scanner
`;

  try {
    await http.post(
      `https://api.telegram.org/bot${token}/sendMessage`,
      {
        chat_id: chatId,
        text: message
      }
    );

    return { sent: true };

  } catch (error) {
    console.error(
      "Telegram notification error:",
      error.message
    );

    return { sent: false };
  }
}

// =====================================
// SIGNAL STORAGE + DUPLICATE PROTECTION
// =====================================

async function saveSignal(signal) {
  const key = [
    signal.pair,
    signal.side,
    signal.candleTime,
    signal.fvg.bottom,
    signal.fvg.top
  ].join("_");

  if (seenSignals.has(key)) return false;

  seenSignals.add(key);

  signal.id = key;
  signal.createdAt = new Date().toISOString();

  signals.unshift(signal);

  signals = signals.slice(0, 500);

  scanStatus.signalCount = signals.length;

  console.log(
    `NEW ${signal.side} SIGNAL: ${signal.pair}`
  );

  await sendTelegram(signal);

  return true;
}

// =====================================
// PAIR SCANNING WORKERS
// =====================================

async function scanPairs(pairs) {
  let index = 0;

  async function worker() {
    while (true) {
      const current = index++;

      if (current >= pairs.length) break;

      const pair = pairs[current];

      try {
        const candles = await getCandles(pair);

        const signal = analyseSMC(pair, candles);

        if (signal) {
          await saveSignal(signal);
        }

      } catch (error) {
        scanStatus.errors++;

        console.error(
          `Pair error ${pair}: ${error.message}`
        );
      }

      scanStatus.scanned++;
    }
  }

  const workerCount = Math.min(
    CONCURRENCY,
    pairs.length
  );

  await Promise.all(
    Array.from(
      { length: workerCount },
      () => worker()
    )
  );
}

// =====================================
// MAIN SCANNER
// =====================================

async function runScanner() {
  if (isScanning) return;

  isScanning = true;

  scanStatus.running = true;
  scanStatus.scanned = 0;
  scanStatus.errors = 0;
  scanStatus.message = "Scanning CoinDCX Futures";

  const started = Date.now();

  console.log("=================================");
  console.log("SMC SCANNER STARTED");
  console.log(new Date().toISOString());

  try {
    const pairs = await getPairs();

    scanStatus.totalPairs = pairs.length;

    console.log(
      `Total USDT Futures pairs: ${pairs.length}`
    );

    await scanPairs(pairs);

    scanStatus.lastScan = new Date().toISOString();

    scanStatus.message = "Scan completed";

  } catch (error) {
    scanStatus.message = error.message;

    console.error(
      "Scanner error:",
      error.message
    );

  } finally {
    scanStatus.running = false;
    isScanning = false;

    scanStatus.duration = Math.round(
      (Date.now() - started) / 1000
    );

    console.log(
      `Scanned ${scanStatus.scanned}/${scanStatus.totalPairs}`
    );

    console.log(
      `Duration: ${scanStatus.duration} seconds`
    );

    console.log("SMC SCAN FINISHED");

    // Schedule next scan 60 seconds after completion
    nextScanAt = Date.now() + SCAN_INTERVAL;

    if (scanTimer) clearTimeout(scanTimer);

    scanTimer = setTimeout(
      runScanner,
      SCAN_INTERVAL
    );
  }
}

// =====================================
// API ROUTES
// =====================================

app.get("/api/health", (req, res) => {
  res.json({
    status: "ONLINE",
    exchange: "CoinDCX",
    strategy: "SMC FVG Rejection",
    timeframe: "5m",
    timestamp: new Date().toISOString()
  });
});

app.get("/api/status", (req, res) => {
  res.json({
    ...scanStatus,
    running: isScanning,

    nextScan: nextScanAt
      ? new Date(nextScanAt).toISOString()
      : null
  });
});

app.get("/api/signals", (req, res) => {
  res.json({
    total: signals.length,
    signals
  });
});

app.get("/api/pairs", async (req, res) => {
  try {
    const pairs = await getPairs();

    res.json({
      total: pairs.length,
      pairs
    });

  } catch (error) {
    res.status(500).json({
      error: error.message
    });
  }
});

app.post("/api/scan", (req, res) => {
  if (isScanning) {
    return res.status(409).json({
      message: "Scanner already running"
    });
  }

  runScanner();

  res.json({
    message: "Manual scan started"
  });
});

// =====================================
// ROOT / DASHBOARD
// =====================================

app.get("/", (req, res) => {
  res.sendFile(
    path.join(__dirname, "public", "index.html")
  );
});

// =====================================
// SERVER START
// =====================================

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log("---------------------------------");
  console.log("UD COINDCX SMC AUTO SCANNER");
  console.log("SERVER ONLINE");
  console.log(`PORT: ${PORT}`);
  console.log("TIMEFRAME: 5 MINUTES");
  console.log("SCAN INTERVAL: 60 SECONDS");
  console.log("---------------------------------");

  // Start first scan immediately
  runScanner();
});

// =====================================
// SAFE SHUTDOWN
// =====================================

function shutdown() {
  console.log("Shutting down scanner...");

  if (scanTimer) clearTimeout(scanTimer);

  server.close(() => {
    process.exit(0);
  });

  setTimeout(() => process.exit(1), 10000);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

process.on("unhandledRejection", error => {
  console.error("Unhandled rejection:", error);
});

process.on("uncaughtException", error => {
  console.error("Uncaught exception:", error);
});
