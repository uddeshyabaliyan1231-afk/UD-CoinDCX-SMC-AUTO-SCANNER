
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const axios = require("axios");

const app = express();

app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const INTERVAL = 60 * 1000;
const TIMEFRAME = "5";
const CONCURRENCY = 4;

const BASE = "https://api.coindcx.com";
const PUBLIC = "https://public.coindcx.com";

let signals = [];
let scanStatus = {
  running: false,
  lastScan: null,
  nextScan: null,
  totalPairs: 0,
  scanned: 0,
  errors: 0,
  signalCount: 0
};

let isScanning = false;
let lastSignalKeys = new Set();

const http = axios.create({
  timeout: 15000,
  headers: {
    "User-Agent": "UD-CoinDCX-SMC-Scanner/1.0"
  }
});

// ----------------------------------
// HELPERS
// ----------------------------------

const sleep = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

function number(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function normalizeCandles(data) {
  if (!Array.isArray(data)) return [];

  return data.map(c => {
    let time = number(
      c.time ?? c.open_time ?? c.timestamp ?? c.t
    );

    if (time > 0 && time < 1e12) {
      time *= 1000;
    }

    return {
      time,
      open: number(c.open ?? c.o),
      high: number(c.high ?? c.h),
      low: number(c.low ?? c.l),
      close: number(c.close ?? c.c),
      volume: number(c.volume ?? c.v)
    };
  })
  .filter(c =>
    c.time > 0 &&
    c.open > 0 &&
    c.high > 0 &&
    c.low > 0 &&
    c.close > 0
  )
  .sort((a, b) => a.time - b.time);
}

// ----------------------------------
// COINDCX ACTIVE FUTURES PAIRS
// ----------------------------------

async function getPairs() {
  const url =
    BASE +
    "/exchange/v1/derivatives/futures/data/active_instruments?margin_currency_short_name[]=USDT";

  const response = await http.get(url);

  let data = response.data;

  if (data && data.instruments) {
    data = data.instruments;
  }

  if (!Array.isArray(data)) {
    throw new Error("Invalid CoinDCX instruments response");
  }

  return [...new Set(
    data
      .map(item =>
        typeof item === "string" ? item : item.pair
      )
      .filter(pair =>
        typeof pair === "string" &&
        pair.startsWith("B-") &&
        pair.endsWith("_USDT")
      )
  )];
}

// ----------------------------------
// FETCH 5 MIN FUTURES CANDLES
// ----------------------------------

async function getCandles(pair) {
  const now = Math.floor(Date.now() / 1000);

  const from = now - (120 * 300);
  const to = now;

  const response = await http.get(
    PUBLIC + "/market_data/candlesticks",
    {
      params: {
        pair,
        from,
        to,
        resolution: TIMEFRAME,
        pcode: "f"
      }
    }
  );

  return normalizeCandles(response.data);
}

// ----------------------------------
// MARKET STRUCTURE
// ----------------------------------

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
      if (
        candles[i].high <= candles[i-j].high ||
        candles[i].low >= candles[i-j].low
      ) {
        isHigh = isHigh && false;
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

    if (isHigh) highs.push({ index: i, price: candles[i].high });
    if (isLow) lows.push({ index: i, price: candles[i].low });
  }

  return { highs, lows };
}

// ----------------------------------
// LIQUIDITY SWEEP
// ----------------------------------

function findSweep(candles) {
  const n = candles.length;
  const start = Math.max(20, n - 18);

  let bullish = null;
  let bearish = null;

  for (let i = start; i < n - 1; i++) {
    const c = candles[i];
    const previous = candles.slice(i - 12, i);

    const priorLow = Math.min(...previous.map(x => x.low));
    const priorHigh = Math.max(...previous.map(x => x.high));

    // Sell-side liquidity sweep
    if (
      c.low < priorLow &&
      c.close > priorLow
    ) {
      bullish = {
        index: i,
        price: c.low,
        level: priorLow
      };
    }

    // Buy-side liquidity sweep
    if (
      c.high > priorHigh &&
      c.close < priorHigh
    ) {
      bearish = {
        index: i,
        price: c.high,
        level: priorHigh
      };
    }
  }

  return { bullish, bearish };
}

// ----------------------------------
// DISPLACEMENT
// ----------------------------------

function isDisplacement(candles, index, direction) {
  if (index < 12) return false;

  const c = candles[index];

  const body = Math.abs(c.close - c.open);
  const range = c.high - c.low;

  if (!range || !body) return false;

  const previous = candles.slice(index - 10, index);

  const averageBody =
    previous.reduce(
      (sum, x) => sum + Math.abs(x.close - x.open),
      0
    ) / previous.length;

  const strongBody = body >= averageBody * 1.3;
  const bodyRatio = body / range >= 0.60;

  const directional =
    direction === "BUY"
      ? c.close > c.open
      : c.close < c.open;

  return strongBody && bodyRatio && directional;
}

// ----------------------------------
// FVG DETECTION
// ----------------------------------

function findFVG(candles, direction, afterIndex) {
  const n = candles.length;
  const found = [];

  for (let i = Math.max(2, afterIndex + 1); i < n - 1; i++) {
    const first = candles[i - 2];
    const third = candles[i];

    if (direction === "BUY") {
      if (third.low > first.high) {
        found.push({
          type: "BULLISH",
          bottom: first.high,
          top: third.low,
          index: i,
          time: third.time
        });
      }
    }

    if (direction === "SELL") {
      if (third.high < first.low) {
        found.push({
          type: "BEARISH",
          bottom: third.high,
          top: first.low,
          index: i,
          time: third.time
        });
      }
    }
  }

  return found;
}

// ----------------------------------
// STRONG REJECTION CANDLE
// ----------------------------------

function isStrongRejection(c, direction) {
  const body = Math.abs(c.close - c.open);
  const range = c.high - c.low;

  if (!range || !body) return false;

  const upperWick =
    c.high - Math.max(c.open, c.close);

  const lowerWick =
    Math.min(c.open, c.close) - c.low;

  const closePosition =
    (c.close - c.low) / range;

  const bullish =
    c.close > c.open &&
    (
      lowerWick >= body * 1.3 ||
      closePosition >= 0.75
    );

  const bearish =
    c.close < c.open &&
    (
      upperWick >= body * 1.3 ||
      closePosition <= 0.25
    );

  return direction === "BUY" ? bullish : bearish;
}

// ----------------------------------
// CHOCH / BOS CONFIRMATION
// ----------------------------------

function structureConfirmation(
  candles,
  pivots,
  sweep,
  direction
) {
  if (!sweep) return false;

  const relevantHighs = pivots.highs.filter(
    p => p.index < sweep.index
  );

  const relevantLows = pivots.lows.filter(
    p => p.index < sweep.index
  );

  const lastHigh = relevantHighs.at(-1);
  const lastLow = relevantLows.at(-1);

  if (direction === "BUY" && !lastHigh) return false;
  if (direction === "SELL" && !lastLow) return false;

  for (
    let i = sweep.index + 1;
    i < candles.length - 1;
    i++
  ) {
    const c = candles[i];

    if (
      direction === "BUY" &&
      c.close > lastHigh.price &&
      isDisplacement(candles, i, "BUY")
    ) return true;

    if (
      direction === "SELL" &&
      c.close < lastLow.price &&
      isDisplacement(candles, i, "SELL")
    ) return true;
  }

  return false;
}

// ----------------------------------
// COMPLETE SMC ANALYSIS
// ----------------------------------

function analyseSMC(pair, rawCandles) {
  const candleBoundary =
    Math.floor(Date.now() / 300000) * 300000;

  // Ignore currently forming candle
  const candles = rawCandles.filter(
    c => c.time < candleBoundary
  );

  if (candles.length < 60) return null;

  const n = candles.length;
  const last = candles[n - 1];

  const pivots = findPivots(candles);
  const sweeps = findSweep(candles);

  const setups = [];

  for (const direction of ["BUY", "SELL"]) {
    const sweep =
      direction === "BUY"
        ? sweeps.bullish
        : sweeps.bearish;

    if (!sweep) continue;

    const displacementIndex = candles.findIndex(
      (c, i) =>
        i > sweep.index &&
        i < n - 1 &&
        isDisplacement(candles, i, direction)
    );

    if (displacementIndex === -1) continue;

    const structureOK = structureConfirmation(
      candles,
      pivots,
      sweep,
      direction
    );

    if (!structureOK) continue;

    const fvgs = findFVG(
      candles,
      direction,
      Math.max(sweep.index, displacementIndex - 1)
    );

    const fvg = fvgs
      .filter(z => z.index < n - 1)
      .at(-1);

    if (!fvg) continue;

    // FVG must be retested by the last closed candle
    const intersects =
      last.low <= fvg.top &&
      last.high >= fvg.bottom;

    if (!intersects) continue;

    if (!isStrongRejection(last, direction)) continue;

    const entry = last.close;

    const sl = direction === "BUY"
      ? Math.min(sweep.price, last.low) * 0.999
      : Math.max(sweep.price, last.high) * 1.001;

    const risk = Math.abs(entry - sl);

    if (!risk || entry <= 0) continue;

    const tp = direction === "BUY"
      ? entry + risk * 2
      : entry - risk * 2;

    setups.push({
      pair,
      side: direction,
      entry: Number(entry.toPrecision(8)),
      stopLoss: Number(sl.toPrecision(8)),
      target: Number(tp.toPrecision(8)),
      riskReward: "1:2",
      fvg: {
        bottom: fvg.bottom,
        top: fvg.top
      },
      sweepPrice: sweep.price,
      candleTime: last.time,
      confirmation: "FVG + STRONG REJECTION",
      structure: direction === "BUY"
        ? "BULLISH CHOCH/BOS"
        : "BEARISH CHOCH/BOS"
    });
  }

  return setups[0] || null;
}

// ----------------------------------
// TELEGRAM NOTIFICATION
// ----------------------------------

async function sendTelegram(signal) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!token || !chatId) return;

  const emoji =
    signal.side === "BUY" ? "🟢" : "🔴";

  const message = `
${emoji} SMC ${signal.side} SIGNAL

Coin: ${signal.pair}
Timeframe: 5 Minutes

Entry: ${signal.entry}
Stop Loss: ${signal.stopLoss}
Target: ${signal.target}

Risk Reward: ${signal.riskReward}

Confirmation:
${signal.confirmation}

Structure:
${signal.structure}

FVG: ${signal.fvg.bottom} - ${signal.fvg.top}

Scanner: UD CoinDCX SMC
`;

  try {
    await http.post(
      `https://api.telegram.org/bot${token}/sendMessage`,
      {
        chat_id: chatId,
        text: message
      }
    );
  } catch (error) {
    console.error(
      "Telegram error:",
      error.message
    );
  }
}

// ----------------------------------
// SAVE NEW SIGNAL
// ----------------------------------

async function saveSignal(signal) {
  const key = [
    signal.pair,
    signal.side,
    signal.candleTime,
    signal.fvg.bottom,
    signal.fvg.top
  ].join("_");

  if (lastSignalKeys.has(key)) return;

  lastSignalKeys.add(key);

  signal.id = key;
  signal.createdAt = new Date().toISOString();

  signals.unshift(signal);
  signals = signals.slice(0, 500);

  scanStatus.signalCount = signals.length;

  console.log(
    `NEW ${signal.side}: ${signal.pair}`
  );

  await sendTelegram(signal);
}

// ----------------------------------
// CONCURRENT PAIR SCANNING
// ----------------------------------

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
          `Scan error ${pair}:`,
          error.message
        );
      }

      scanStatus.scanned++;

      // Small delay to reduce API pressure
      await sleep(100);
    }
  }

  await Promise.all(
    Array.from(
      { length: CONCURRENCY },
      () => worker()
    )
  );
}

// ----------------------------------
// MAIN SCAN ENGINE
// ----------------------------------

async function runScanner() {
  if (isScanning) {
    console.log("Previous scan still running.");
    return;
  }

  isScanning = true;
  scanStatus.running = true;
  scanStatus.scanned = 0;
  scanStatus.errors = 0;

  const started = Date.now();

  console.log("SMC SCAN STARTED");

  try {
    const pairs = await getPairs();

    scanStatus.totalPairs = pairs.length;

    console.log(
      `Active USDT Futures pairs: ${pairs.length}`
    );

    await scanPairs(pairs);

    scanStatus.lastScan = new Date().toISOString();

    console.log(
      `SCAN COMPLETE: ${scanStatus.scanned}/${pairs.length}`
    );

  } catch (error) {
    console.error("Main scanner error:", error.message);
  } finally {
    isScanning = false;
    scanStatus.running = false;

    const elapsed = Date.now() - started;

    console.log(
      `Scan duration: ${Math.round(elapsed / 1000)} seconds`
    );
  }
}

// ----------------------------------
// API ROUTES
// ----------------------------------

app.get("/", (req, res) => {
  res.json({
    name: "UD CoinDCX SMC Auto Scanner",
    status: "ONLINE",
    timeframe: "5m",
    interval: "60 seconds"
  });
});

app.get("/api/health", (req, res) => {
  res.json({
    status: "OK",
    time: new Date().toISOString()
  });
});

app.get("/api/status", (req, res) => {
  res.json({
    ...scanStatus,
    running: isScanning,
    nextScan: isScanning
      ? null
      : new Date(Date.now() + INTERVAL).toISOString()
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

app.post("/api/scan", async (req, res) => {
  if (isScanning) {
    return res.status(409).json({
      message: "Scanner is already running"
    });
  }

  runScanner();

  res.json({
    message: "Manual scan started"
  });
});

// ----------------------------------
// SERVER START
// ----------------------------------

app.listen(PORT, "0.0.0.0", () => {
  console.log(
    `SMC SERVER RUNNING ON PORT ${PORT}`
  );

  // First scan immediately
  runScanner();

  // Automatic 60-second scanning
  setInterval(() => {
    if (!isScanning) {
      runScanner();
    }
  }, INTERVAL);
});
