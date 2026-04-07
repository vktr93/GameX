require('dotenv').config();
const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');

const app = express();
app.use(cors());
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });
const PORT = process.env.PORT || 3000;

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

// --- GAME STATE ---
let currentMultiplier = 1.00;
let gamePhase = 'waiting';
let crashPoint = 0;
let activeBets = new Map(); 
let connectedPlayers = new Map();

// --- SMART BALANCE TRACKING ---
let playerBalances = new Map(); // Fast RAM balances
let dirtyBalances = new Set();  // Tracks who needs to be saved to DB

function generateCrashPoint() {
    const rand = Math.random() * 100;
    let crashAt;
    if (rand < 25) crashAt = 1.01;
    else if (rand < 50) crashAt = 1.02 + Math.random() * (1.99 - 1.02);
    else if (rand < 70) crashAt = 2.00 + Math.random() * (2.99 - 2.00);
    else if (rand < 85) crashAt = 3.00 + Math.random() * (4.99 - 3.00);
    else if (rand < 92) crashAt = 5.00 + Math.random() * (9.99 - 5.00);
    else if (rand < 96) crashAt = 10.00 + Math.random() * (19.99 - 10.00);
    else if (rand < 98) crashAt = 20.00 + Math.random() * (49.99 - 20.00);
    else if (rand < 99.5) crashAt = 50.00 + Math.random() * (99.99 - 50.00);
    else crashAt = 100.00;
    return parseFloat(crashAt.toFixed(2));
}

function broadcast(data) {
    wss.clients.forEach(client => {
        if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(data));
    });
}

// BATCH SYNC: Saves all changed RAM balances to DB
async function syncDirtyBalances() {
    if (dirtyBalances.size === 0) return;
    console.log(`[SYNC] Saving ${dirtyBalances.size} active player balances to Supabase...`);
    
    for (const uid of dirtyBalances) {
        const bal = playerBalances.get(uid);
        if (bal !== undefined) {
            // We added error logging here!
            const { error } = await supabase.from('profiles').update({ jeton_balance: bal }).eq('id', uid);
            
            if (error) {
                console.error(`[DB ERROR] Failed to save balance for ${uid}:`, error.message);
            } else {
                console.log(`[DB SUCCESS] Saved ${uid} new balance: ${bal}`);
            }
        }
    }
    dirtyBalances.clear(); // Reset until next round
}

async function startGameCycle() {
    if (gamePhase !== 'waiting' && gamePhase !== 'crashed') return;
    
    console.log('--- NEW ROUND STARTING ---');
    gamePhase = 'betting';
    currentMultiplier = 1.00;
    activeBets.clear();
    crashPoint = generateCrashPoint(); 

    broadcast({ type: 'game_phase_change', phase: gamePhase, multiplier: currentMultiplier });

    setTimeout(() => {
        gamePhase = 'rising';
        console.log(`Jet taking off! Target crash: ${crashPoint}x`);
        broadcast({ type: 'game_phase_change', phase: gamePhase });
        riseMultiplier();
    }, 10000); 
}

async function riseMultiplier() {
    if (gamePhase !== 'rising') return;
    
    let currentIncrement = 0.01;

    // --- THE 4-GEAR SPEED CURVE ---
    // The loop runs every 100ms (10 times a second). 
    // We dynamically calculate the increment based on the current multiplier.
    
    if (currentMultiplier < 3.00) {
        // GEAR 1: Slow & Suspenseful (1.00x to 3.00x)
        // Ranges from adding 0.01 to 0.04 per tick.
        currentIncrement = 0.01 + (0.03 * ((currentMultiplier - 1.0) / 2.0));
        
    } else if (currentMultiplier < 7.00) {
        // GEAR 2: Picking up speed (3.00x to 7.00x)
        // Ranges from adding 0.04 to 0.12 per tick.
        currentIncrement = 0.04 + (0.08 * ((currentMultiplier - 3.0) / 4.0));
        
    } else if (currentMultiplier < 25.00) {
        // GEAR 3: High Speed (7.00x to 25.00x)
        // Ranges from adding 0.12 to 0.50 per tick.
        currentIncrement = 0.12 + (0.38 * ((currentMultiplier - 7.0) / 18.0));
        
    } else {
        // GEAR 4: Very High Speed (25.00x to 100.00x)
        // Ranges from adding 0.50 to 2.00 per tick. The numbers will fly!
        currentIncrement = 0.50 + (1.50 * ((currentMultiplier - 25.0) / 75.0));
    }

    currentMultiplier += currentIncrement;

    if (currentMultiplier >= crashPoint || currentMultiplier >= 100.00) {
        const finalCrashPoint = parseFloat(Math.min(currentMultiplier, crashPoint, 100.00).toFixed(2));
        console.log(`💥 CRASHED at ${finalCrashPoint}x!`);
        gamePhase = 'crashed';
        
        broadcast({ type: 'crash', multiplier: finalCrashPoint, phase: gamePhase });
        
        // Sync database on crash
        syncDirtyBalances();

        // 5 second pause before the next round
        setTimeout(startGameCycle, 5000);
    } else {
        broadcast({ type: 'multiplier_update', multiplier: parseFloat(currentMultiplier.toFixed(2)) });
        setTimeout(riseMultiplier, 100); // 100ms tick rate
    }
}

wss.on('connection', (ws) => {
    let userId = null;

    ws.on('message', async (message) => {
        try {
            const parsed = JSON.parse(message);
            
            // 1. AUTHENTICATION & SMART LOAD
            if (parsed.type === 'auth') {
                userId = parsed.data.publicKey;
                connectedPlayers.set(userId, ws);
                
                let startingBalance = 0;

                // FIX: Check if they are still in RAM (they just refreshed)
                if (playerBalances.has(userId)) {
                    startingBalance = playerBalances.get(userId);
                    console.log(`[AUTH] User ${userId} reconnected quickly. Using RAM balance: ${startingBalance}`);
                } else {
                    // Fresh login, hit the DB
                    const { data, error } = await supabase.from('profiles').select('jeton_balance').eq('id', userId).single();
                    startingBalance = data && !error ? data.jeton_balance : 0;
                    playerBalances.set(userId, startingBalance);
                    console.log(`[AUTH] User ${userId} logged in. Loaded DB balance: ${startingBalance}`);
                }
                
                // Check if they had an active bet flying when they refreshed
                const existingBet = activeBets.get(userId)?.betAmount || null;

                ws.send(JSON.stringify({ 
                    type: 'init_game_state', 
                    phase: gamePhase, 
                    multiplier: currentMultiplier,
                    balance: startingBalance,
                    activeBet: existingBet
                }));
                return;
            }

            if (!userId) return;

            // 2. PLACE BET
            if (parsed.type === 'place_bet_offchain') {
                if (gamePhase !== 'betting' || activeBets.has(userId)) return;
                
                const betAmount = parsed.data.amount;
                let currentBalance = playerBalances.get(userId) || 0;

                if (currentBalance < betAmount) {
                    return ws.send(JSON.stringify({ type: 'error', message: 'Insufficient Jetons' }));
                }

                // Update RAM & Mark Dirty
                currentBalance -= betAmount;
                playerBalances.set(userId, currentBalance);
                activeBets.set(userId, { betAmount, ws });
                dirtyBalances.add(userId); // Flag for DB sync

                ws.send(JSON.stringify({ type: 'bet_acknowledged', bet: { amount: betAmount }, balance: currentBalance }));
                console.log(`[BET] User bet ${betAmount}. RAM Balance: ${currentBalance}`);
            }

            // 3. CASH OUT
            if (parsed.type === 'cash_out') {
                if (gamePhase !== 'rising' || !activeBets.has(userId)) return;

                const bet = activeBets.get(userId);
                activeBets.delete(userId); 

                const winnings = bet.betAmount * currentMultiplier;
                let currentBalance = playerBalances.get(userId) || 0;
                
                // Update RAM & Mark Dirty
                currentBalance += winnings;
                playerBalances.set(userId, currentBalance);
                dirtyBalances.add(userId); // Flag for DB sync

                ws.send(JSON.stringify({ type: 'cash_out_success', balance: currentBalance, winnings: winnings }));
                console.log(`[WIN] User cashed out ${winnings.toFixed(2)}. RAM Balance: ${currentBalance}`);
            }
        } catch (err) { console.error('WS Error:', err.message); }
    });

    // 4. GRACEFUL DISCONNECT
    ws.on('close', async () => {
        if (userId) {
            connectedPlayers.delete(userId);
            
            // If they have unsaved changes, force a DB save right now
            if (dirtyBalances.has(userId)) {
                const finalBalance = playerBalances.get(userId);
                const { error } = await supabase.from('profiles').update({ jeton_balance: finalBalance }).eq('id', userId);
                
                if (error) {
                    console.error(`[DB ERROR on Disconnect]:`, error.message);
                } else {
                    console.log(`[DISCONNECT] Saved ${userId} final balance to DB: ${finalBalance}`);
                }
                dirtyBalances.delete(userId);
            }

            // GRACE PERIOD: Keep them in RAM for 30 seconds just in case they refreshed
            setTimeout(() => {
                if (!connectedPlayers.has(userId)) {
                    playerBalances.delete(userId);
                    activeBets.delete(userId); // They are gone for good, forfeit the bet
                }
            }, 30000);
        }
    });
});

server.listen(PORT, () => {
    console.log(`Backend server running on http://localhost:${PORT}`);
    startGameCycle();
});