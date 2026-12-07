const express = require("express");
const http = require("http");
const net = require("net");
const { Server } = require("socket.io");
const { spawn } = require("child_process");
const path = require("path");
const cors = require("cors");
const fs = require("fs");

const dbPath = path.join(__dirname, 'db.json');
let aiStats = { invoice: 0, booking: 0, ofd: 0, cancel: 0 };
if (fs.existsSync(dbPath)) {
    try {
        aiStats = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    } catch (e) {
        console.error("Error reading db.json", e);
    }
}
function saveAiStats() {
    fs.writeFileSync(dbPath, JSON.stringify(aiStats, null, 2));
    io.emit('ai-stats-update', aiStats);
}

// --- Historical Event Tracking ---
const historyPath = path.join(__dirname, 'history.json');
let aiHistory = [];
if (fs.existsSync(historyPath)) {
    try {
        aiHistory = JSON.parse(fs.readFileSync(historyPath, 'utf8'));
    } catch (e) { console.error("Error reading history.json", e); }
}

function logAiEvent(type) {
    const event = { type, timestamp: new Date().toISOString() };
    aiHistory.push(event);
    fs.writeFileSync(historyPath, JSON.stringify(aiHistory, null, 2));
}


const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

const getAvailablePort = (port) => {
    return new Promise((resolve) => {
        const srv = net.createServer();
        srv.unref();
        srv.on("error", () => {
            resolve(getAvailablePort(port + 1));
        });
        srv.listen(port, () => {
            srv.close(() => resolve(port));
        });
    });
};

// Middleware
app.use(cors());
app.use(express.static("public"));
app.use(express.json());

// Store active process to prevent multiple runs or allow killing
let activeProcess = null;
let cachedStats = null;

// CENTRALIZED STATS SYNC
function startStatsSync() {
  const scriptPath = path.join(__dirname, 'farmkart-automation', 'stats.js');

  const fetchStats = () => {
    console.log("[Stats Manager] Starting periodic scrape...");
    const child = spawn('node', [scriptPath], {
      cwd: path.dirname(scriptPath),
      env: { ...process.env }
    });

    let output = "";
    child.stdout.on('data', (data) => {
      output += data.toString();
    });

    child.on('close', (code) => {
      try {
        const cleanOutput = output.trim().split('\n').pop(); // Get the last line (JSON)
        if (cleanOutput.startsWith('{')) {
          cachedStats = JSON.parse(cleanOutput);
          console.log("[Stats Manager] Stats updated successfully.");
          io.emit('stats-update', cachedStats);
        }
      } catch (e) {
        console.error("[Stats Manager] Failed to parse output:", e);
      }
    });
  };

  // Initial fetch and interval
  fetchStats();
  setInterval(fetchStats, 60000); // Sync every 60 seconds
}

// Start sync service
startStatsSync();

// Helper to spawn process
function runScript(scriptPath, args, socket) {
  if (activeProcess) {
    socket.emit(
      "log",
      "⚠️ Another process is already running. Please stop it first or wait.\n",
    );
    return;
  }

  const child = spawn("node", [scriptPath, ...args], {
    cwd: path.dirname(scriptPath), // execute in the script's directory
    env: { ...process.env, FORCE_COLOR: "1" }, // Preserve colors
  });

  activeProcess = child;

  socket.emit("process-start", { pid: child.pid });
  socket.emit("log", `🚀 Process started: ${path.basename(scriptPath)}\n`);

  child.stdout.on("data", (data) => {
    const lines = data.toString().split("\n");
    lines.forEach((line) => {
      if (line.trim()) {
          socket.emit("log", line);
          
          // --- AI Stats Tracking ---
          if (line.includes("✅ Invoice Generated Successfully!")) {
              aiStats.invoice++;
              logAiEvent('invoice'); 
              saveAiStats();
          } else if (line.match(/✅ \[Order (.*?)\] Form Successfully Filled/)) {
              const orderId = line.match(/✅ \[Order (.*?)\]/)[1];
              aiStats.booking++;
              logAiEvent('booking', orderId);
              saveAiStats();
          } else if (line.match(/✅ OFD DONE → Row (.*?)/)) {
              const rowId = line.match(/Row (.*?)$/)[1];
              aiStats.ofd++;
              logAiEvent('ofd', `Row ${rowId}`);
              saveAiStats();
          } else if (line.includes("✅ Cancellation submitted!")) {
              aiStats.cancel++;
              logAiEvent('cancel');
              saveAiStats();
          }
      }
    });
  });

  child.stderr.on("data", (data) => {
    const lines = data.toString().split("\n");
    lines.forEach((line) => {
      if (line.trim()) socket.emit("log", `err: ${line}`);
    });
  });

  child.on("close", (code) => {
    socket.emit("log", `\n🏁 Process exited with code ${code}\n`);
    socket.emit("process-end", { code });
    activeProcess = null;
  });

  child.on("error", (err) => {
    socket.emit("log", `\n❌ Failed to start process: ${err.message}\n`);
    activeProcess = null;
  });
}

// Socket Connection
io.on("connection", (socket) => {
  console.log("Client connected:", socket.id);

  // Send cached stats immediately
  if (cachedStats) {
    socket.emit('stats-update', cachedStats);
  }
  socket.emit('ai-stats-update', aiStats);

  socket.on('request-ai-stats', () => {
    socket.emit('ai-stats-update', aiStats);
  });

  socket.on('request-timeframe-stats', (timeframe) => {
    if (timeframe === 'all') {
      const stats = {
        total: (aiStats.invoice || 0) + (aiStats.booking || 0) + (aiStats.ofd || 0) + (aiStats.cancel || 0),
        invoice: aiStats.invoice || 0,
        booking: aiStats.booking || 0,
        ofd: aiStats.ofd || 0,
        cancel: aiStats.cancel || 0
      };
      socket.emit('timeframe-stats-response', stats);
      return;
    }

    const now = new Date();
    let startDate = new Date(0); // All Time default

    if (timeframe === 'today') {
      startDate = new Date(now.setHours(0, 0, 0, 0));
    } else if (timeframe === 'week') {
      startDate = new Date(now.setDate(now.getDate() - 7));
    } else if (timeframe === 'month') {
      startDate = new Date(now.setMonth(now.getMonth() - 1));
    }

    const filtered = aiHistory.filter(event => new Date(event.timestamp) >= startDate);
    
    // Calculate totals for the filtered range
    const stats = {
      total: filtered.length,
      invoice: filtered.filter(e => e.type === 'invoice').length,
      booking: filtered.filter(e => e.type === 'booking').length,
      ofd: filtered.filter(e => e.type === 'ofd').length,
      cancel: filtered.filter(e => e.type === 'cancel').length
    };

    socket.emit('timeframe-stats-response', stats);
  });

  socket.on("start-invoice", (data) => {
    const scriptPath = path.join(__dirname, "invoice-automation", "index.js");
    const args = ["--auto"];

    if (data.startRow) args.push("--startRow", data.startRow);
    if (data.limit) args.push("--limit", data.limit);

    runScript(scriptPath, args, socket);
  });


  socket.on("start-ofd", (data) => {
    const scriptPath = path.join(__dirname, "farmkart-automation", "index.js");
    const args = [];

    // Pass arguments
    if (data.startRow) args.push("--startRow", data.startRow);
    if (data.limit) args.push("--limit", data.limit);

    runScript(scriptPath, args, socket);
  });

  socket.on("start-booking", (data) => {
    const scriptPath = path.join(
      __dirname,
      "order-booking-automation",
      "index.js",
    );
    const args = [];

    // Pass arguments
    if (data.startRow) args.push("--startRow", data.startRow);
    if (data.limit) args.push("--limit", data.limit);
    // Force auto mode for web execution
    args.push("--auto");

    runScript(scriptPath, args, socket);
  });

  socket.on("start-cancel", (data) => {
    const scriptPath = path.join(__dirname, "cancel-automation", "index.js");
    const args = [];

    // Detect input type: ≤4 digits = row number, ≥6 digits = order ID
    const inputVal = String(data.startRow || '').trim();
    if (inputVal.length <= 4) {
      // Row Number mode
      args.push("--startRow", inputVal);
    } else {
      // Direct Order ID mode
      args.push("--orderId", inputVal);
    }

    if (data.limit && parseInt(data.limit) > 0) {
      args.push("--limit", data.limit);
    }

    runScript(scriptPath, args, socket);
  });

  // ── PRINT AUTOMATION (isolated — do not mix with other handlers) ──
  socket.on("start-print", (data) => {
    const scriptPath = path.join(__dirname, "print-automation", "index.js");
    const args = ["--auto"];

    if (data.startRow) args.push("--startRow", data.startRow);
    if (data.limit && parseInt(data.limit) > 0) args.push("--limit", data.limit);

    runScript(scriptPath, args, socket);
  });

  socket.on("stop-process", () => {
    if (activeProcess) {
      activeProcess.kill();
      activeProcess = null;
      socket.emit("log", "\n🛑 Process terminated by user.\n");
      socket.emit("process-end", { code: "KILL" });
    }
  });
});

const DEFAULT_PORT = parseInt(process.env.PORT, 10) || 3005;

getAvailablePort(DEFAULT_PORT).then((port) => {
  server.listen(port, () => {
    console.log(`Server running at http://localhost:${port}`);
  });
});
