const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const { Resend } = require('resend');
require('dotenv').config();

const pool = require('./db');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_LIVE_SECRET_KEY;
const resend = new Resend(process.env.RESEND_API_KEY);
const saltRounds = 10;

// Emoji Question (4-Emoji Pick & Guess) constants
const EQ_SET_SECONDS = 20;
const EQ_GUESS_SECONDS = 8;
const EQ_RESULT_PAUSE_MS = 6000;

let otpStorage = {};
let activeUserSessions = {};
let reservedChallenges = {};

const makeHttpsRequest = (options, postData = null) => {
    return new Promise((resolve, reject) => {
        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => resolve(data));
        });
        req.on('error', (e) => reject(e));
        if (postData) {
            req.write(postData);
        }
        req.end();
    });
};

// ==========================================
// FULL EMOJI POOL & 4-EMOJI HELPERS
// ==========================================
function buildAllEmojisPool() {
    const emojis = [];
    const seen = new Set();

    const addCodePoint = (cp) => {
        try {
            const ch = String.fromCodePoint(cp);
            if (!seen.has(ch)) {
                seen.add(ch);
                emojis.push(ch);
            }
        } catch (_) {}
    };

    const addRange = (start, end) => {
        for (let cp = start; cp <= end; cp++) {
            addCodePoint(cp);
        }
    };

    addRange(0x1F600, 0x1F64F);
    addRange(0x1F300, 0x1F5FF);
    addRange(0x1F680, 0x1F6FF);
    addRange(0x1F900, 0x1F9FF);
    addRange(0x1FA70, 0x1FAFF);
    addRange(0x2600, 0x26FF);
    addRange(0x2700, 0x27BF);

    for (let i = 0x1F1E6; i <= 0x1F1FF; i++) {
        for (let j = 0x1F1E6; j <= 0x1F1FF; j++) {
            const flag = String.fromCodePoint(i) + String.fromCodePoint(j);
            if (!seen.has(flag)) {
                seen.add(flag);
                emojis.push(flag);
            }
        }
    }

    return emojis;
}

const EMOJI_POOL = buildAllEmojisPool();

function shuffleArray(arr) {
    const copy = [...arr];
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
}

function getRandomFallbackEmojiSet() {
    const picked = shuffleArray(EMOJI_POOL).slice(0, 4);
    return {
        emojis: picked,
        secretEmoji: picked[0]
    };
}

async function refundMatchStakes(room, reasonDesc) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        for (const username of room.players) {
            const stake = Number(room.stake);
            await client.query('UPDATE users SET balance = balance + $1 WHERE username = $2', [stake, username]);
            await client.query(
                'INSERT INTO transactions (email, type, amount, description) SELECT email, $1, $2, $3 FROM users WHERE username = $4',
                ['REFUND', stake, reasonDesc, username]
            );
        }
        await client.query('COMMIT');
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

// ==========================================
// INITIALIZE DATABASE TABLES
// ==========================================
async function initDB() {
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS withdrawals (
                id SERIAL PRIMARY KEY,
                username VARCHAR(255) NOT NULL,
                amount DECIMAL(12, 2) NOT NULL,
                bank_name VARCHAR(255) NOT NULL,
                account_number VARCHAR(50) NOT NULL,
                account_name VARCHAR(255) NOT NULL,
                status VARCHAR(50) DEFAULT 'Pending',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS admin_income_logs (
                id SERIAL PRIMARY KEY,
                type VARCHAR(50) NOT NULL,
                description TEXT NOT NULL,
                amount DECIMAL(12, 2) NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);

        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by VARCHAR(255) DEFAULT NULL`);
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_earnings DECIMAL(12, 2) DEFAULT 0.00`);
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_count INTEGER DEFAULT 0`);
        
        await pool.query(`
            INSERT INTO admin_income_logs (type, description, amount)
            SELECT 'REFUND', 'System restore for unfulfilled ₦30 withdrawal', 30.00
            WHERE NOT EXISTS (
                SELECT 1 FROM admin_income_logs WHERE description = 'System restore for unfulfilled ₦30 withdrawal'
            )
        `);

        console.log("Database tables and referral columns verified/created successfully.");
    } catch (err) {
        console.error("Error initializing database tables:", err);
    }
}
initDB();

// ==========================================
// 1. SECURE PAYSTACK WEBHOOK ROUTE
// ==========================================
app.post('/paystack-webhook', express.raw({ type: 'application/json' }), async (req, res) => {
    const paystackSignature = req.headers['x-paystack-signature'];

    const hash = crypto
        .createHmac('sha512', PAYSTACK_SECRET_KEY)
        .update(req.body)
        .digest('hex');

    if (hash === paystackSignature) {
        const event = JSON.parse(req.body.toString());

        if (event.event === 'charge.success') {
            const paymentData = event.data;
            const userEmail = paymentData.customer.email;
            const amountPaid = paymentData.amount / 100;
            const reference = paymentData.reference;
            const metadata = paymentData.metadata || {};
            const targetUsername = metadata.username;

            const client = await pool.connect();
            try {
                await client.query('BEGIN');

                const existingTx = await client.query('SELECT id FROM transactions WHERE reference = $1', [reference]);
                if (existingTx.rows.length > 0) {
                    await client.query('ROLLBACK');
                    console.log(`Duplicate webhook ignored for reference: ${reference}`);
                    return res.status(200).send('Webhook already processed');
                }

                let userCheck;
                if (targetUsername) {
                    userCheck = await client.query('SELECT email FROM users WHERE username = $1', [targetUsername]);
                }
                
                if (!userCheck || userCheck.rows.length === 0) {
                    userCheck = await client.query('SELECT email FROM users WHERE email = $1', [userEmail]);
                }

                if (!userCheck || userCheck.rows.length === 0) {
                    userCheck = await client.query('SELECT email FROM users ORDER BY id ASC LIMIT 1');
                }

                if (userCheck && userCheck.rows.length > 0) {
                    const matchedEmail = userCheck.rows[0].email;

                    await client.query(
                        'UPDATE users SET balance = balance + $1 WHERE email = $2',
                        [amountPaid, matchedEmail]
                    );

                    await client.query(
                        'INSERT INTO transactions (email, type, amount, description, reference) VALUES ($1, $2, $3, $4, $5)',
                        [matchedEmail, 'DEPOSIT', amountPaid, `Funded via Paystack (Ref: ${reference})`, reference]
                    );

                    await client.query('COMMIT');
                    console.log(`Verified & Saved to DB - Credited ₦${amountPaid} to account email: ${matchedEmail} (Ref: ${reference})`);
                } else {
                    await client.query('ROLLBACK');
                    console.error(`Webhook error: Could not find any user account to credit for email ${userEmail}`);
                }
            } catch (err) {
                await client.query('ROLLBACK');
                console.error('Database error processing webhook transaction:', err);
                return res.status(500).send('Database error');
            } finally {
                client.release();
            }
        }

        return res.status(200).send('Webhook received successfully');
    } else {
        console.warn('Unauthorized webhook attempt: Signature mismatch.');
        return res.status(400).send('Invalid signature');
    }
});

// ==========================================
// 2. GENERAL MIDDLEWARE
// ==========================================
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.get('/manifest.json', (req, res) => {
    res.type('application/manifest+json');
    res.sendFile(path.join(__dirname, 'public', 'manifest.json'));
});

app.get('/.well-known/assetlinks.json', (req, res) => {
  const filePath = path.join(__dirname, 'public', '.well-known', 'assetlinks.json');
  res.type('application/json');
  res.sendFile(filePath, (err) => {
    if (err) res.status(404).json({ error: 'assetlinks.json not found', detail: err.code });
  });
});

app.use('/icons', express.static(path.join(__dirname, 'public', 'icons')));
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'money.html'));
});

app.post('/initialize-payment', async (req, res) => {
    let { email, amount, username } = req.body;

    if (!amount) {
        return res.status(400).json({ success: false, message: 'Amount is required.' });
    }

    try {
        if (username) {
            const userRes = await pool.query('SELECT email FROM users WHERE username = $1', [username]);
            if (userRes.rows.length > 0 && userRes.rows[0].email) {
                email = userRes.rows[0].email;
            }
        }
        
        if (!email || email.includes('arcade.com')) {
            email = 'onyejepeter1@gmail.com';
        }

        const params = JSON.stringify({
            email: email,
            amount: amount * 100,
            metadata: {
                username: username || 'unknown'
            }
        });

        const options = {
            hostname: 'api.paystack.co',
            port: 443,
            path: '/transaction/initialize',
            method: 'POST',
            headers: {
                Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
                'Content-Type': 'application/json'
            }
        };

        const reqPaystack = https.request(options, apiRes => {
            let data = '';
            apiRes.on('data', chunk => data += chunk);
            apiRes.on('end', () => {
                try {
                    const response = JSON.parse(data);
                    if (response.status) {
                        res.json({ success: true, data: response.data });
                    } else {
                        res.status(400).json({ success: false, message: response.message || 'Initialization failed' });
                    }
                } catch (e) {
                    res.status(500).json({ success: false, message: 'Invalid response from Paystack API' });
                }
            });
        });

        reqPaystack.on('error', error => {
            console.error(error);
            res.status(500).json({ success: false, message: 'Server connection error to Paystack' });
        });

        reqPaystack.write(params);
        reqPaystack.end();

    } catch (err) {
        console.error('Error initializing payment:', err);
        res.status(500).json({ success: false, message: 'Server error initializing payment' });
    }
});

app.get('/get-banks', (req, res) => {
    const options = {
        hostname: 'api.paystack.co',
        port: 443,
        path: '/bank?country=nigeria',
        method: 'GET',
        headers: {
            Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`
        }
    };

    const reqPaystack = https.request(options, apiRes => {
        let data = '';
        apiRes.on('data', chunk => data += chunk);
        apiRes.on('end', () => {
            try {
                const response = JSON.parse(data);
                if (response.status) {
                    res.json({ success: true, banks: response.data });
                } else {
                    res.status(400).json({ success: false, message: 'Could not fetch bank list.' });
                }
            } catch (e) {
                res.status(500).json({ success: false, message: 'Error parsing bank list.' });
            }
        });
    });

    reqPaystack.on('error', () => res.status(500).json({ success: false, message: 'Network error fetching banks.' }));
    reqPaystack.end();
});

app.post('/verify-bank-account', (req, res) => {
    const { accountNumber, bankCode } = req.body;

    if (!accountNumber || !bankCode) {
        return res.status(400).json({ success: false, message: 'Invalid account number or bank code.' });
    }

    const options = {
        hostname: 'api.paystack.co',
        port: 443,
        path: `/bank/resolve?account_number=${accountNumber}&bank_code=${bankCode}`,
        method: 'GET',
        headers: {
            Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`
        }
    };

    const reqPaystack = https.request(options, apiRes => {
        let data = '';
        apiRes.on('data', chunk => data += chunk);
        apiRes.on('end', () => {
            try {
                const response = JSON.parse(data);
                if (response.status) {
                    res.json({ success: true, accountName: response.data.account_name });
                } else {
                    res.status(400).json({ success: false, message: 'Could not verify account details.' });
                }
            } catch (e) {
                res.status(500).json({ success: false, message: 'Error parsing bank verification response.' });
            }
        });
    });

    reqPaystack.on('error', () => res.status(500).json({ success: false, message: 'Network error verifying bank.' }));
    reqPaystack.end();
});

// ==========================================
// 3. MULTI-GAME ENGINE HELPERS
// ==========================================
let waitingPlayers = [];
let activeRooms = {};
let withdrawalLogs = [];
let supportTickets = [];

function normalizePlayerCount(count) {
    return Number(count) === 3 ? 3 : 2;
}

function getGameLabel(gameType, playerCount) {
    const pc = normalizePlayerCount(playerCount);
    if (gameType === 'whot') return `Naija Whot (${pc}P)`;
    if (gameType === 'emoji-question') return `Emoji Question (${pc}P)`;
    return `Emoji Treasure Hunt (${pc}P)`;
}

function generateWhotDeck() {
    const deck = [];
    const shapes = {
        circle: [1, 2, 3, 4, 5, 7, 8, 10, 11, 12, 13, 14],
        triangle: [1, 2, 3, 4, 5, 7, 8, 10, 11, 12, 13, 14],
        cross: [1, 2, 3, 5, 7, 10, 11, 13, 14],
        square: [1, 2, 3, 5, 7, 10, 11, 13, 14],
        star: [1, 2, 3, 4, 5, 7, 8]
    };

    for (const [shape, numbers] of Object.entries(shapes)) {
        for (const num of numbers) {
            deck.push({ shape, number: num });
        }
    }
    for (let i = 0; i < 5; i++) {
        deck.push({ shape: 'whot', number: 20 });
    }

    for (let i = deck.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [deck[i], deck[j]] = [deck[j], deck[i]];
    }
    return deck;
}

function getNextWhotPlayer(room, currentUsername, skipCount = 0) {
    const list = room.players;
    const idx = list.indexOf(currentUsername);
    if (idx === -1 || list.length === 0) return list[0];
    const nextIdx = (idx + 1 + skipCount) % list.length;
    return list[nextIdx];
}

function drawFromWhotDeck(room, count) {
    const drawn = [];
    for (let i = 0; i < count; i++) {
        if (room.deck.length === 0 && room.discardPile.length > 1) {
            const currentTop = room.discardPile.pop();
            room.deck = room.discardPile.splice(0);
            room.discardPile = [currentTop];
            for (let j = room.deck.length - 1; j > 0; j--) {
                const k = Math.floor(Math.random() * (j + 1));
                [room.deck[j], room.deck[k]] = [room.deck[k], room.deck[j]];
            }
        }
        if (room.deck.length > 0) {
            drawn.push(room.deck.pop());
        }
    }
    return drawn;
}

async function settleMatchWinner(room, winner, gameLabel = 'Emoji Treasure Hunt') {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const participants = room.initialPlayers || room.players;
        const losers = participants.filter(p => p !== winner);
        const stake = Number(room.stake);
        const totalPool = stake * participants.length;

        const commissionRate = stake >= 5000 ? 0.05 : 0.08;
        const totalCommission = Math.round(totalPool * commissionRate);
        const netWinnings = totalPool - totalCommission;

        await client.query(
            'UPDATE users SET balance = balance + $1 WHERE username = $2',
            [netWinnings, winner]
        );

        await client.query(
            'INSERT INTO transactions (email, type, amount, description) SELECT email, $1, $2, $3 FROM users WHERE username = $4',
            ['WIN', netWinnings, `Won ₦${totalPool.toLocaleString()} ${gameLabel} pool (${commissionRate * 100}% fee: ₦${totalCommission.toLocaleString()})`, winner]
        );

        for (const loser of losers) {
            await client.query(
                'INSERT INTO transactions (email, type, amount, description) SELECT email, $1, $2, $3 FROM users WHERE username = $4',
                ['LOSS', stake, `Lost ${gameLabel} match`, loser]
            );
        }

        const winnerRes = await client.query('SELECT referred_by FROM users WHERE username = $1', [winner]);
        const referrerUsername = winnerRes.rows.length > 0 ? winnerRes.rows[0].referred_by : null;

        let houseNetCut = totalCommission;
        let referralBonus = 0;

        if (referrerUsername) {
            const refCheck = await client.query('SELECT email FROM users WHERE username = $1', [referrerUsername]);
            if (refCheck.rows.length > 0) {
                referralBonus = Math.round(totalPool * 0.01);
                houseNetCut = totalCommission - referralBonus;

                await client.query(
                    'UPDATE users SET balance = balance + $1, referral_earnings = COALESCE(referral_earnings, 0) + $1 WHERE username = $2',
                    [referralBonus, referrerUsername]
                );

                await client.query(
                    'INSERT INTO transactions (email, type, amount, description) VALUES ($1, $2, $3, $4)',
                    [refCheck.rows[0].email, 'REFERRAL', referralBonus, `1% Referral bonus from ${winner}'s ${gameLabel} win in ₦${totalPool.toLocaleString()} pot`]
                );
            }
        }

        const logDesc = referralBonus > 0
            ? `[${gameLabel}] ${commissionRate * 100}% fee on ₦${totalPool.toLocaleString()} pot (₦${houseNetCut.toLocaleString()} house + ₦${referralBonus.toLocaleString()} ref to ${referrerUsername})`
            : `[${gameLabel}] ${commissionRate * 100}% fee on ₦${totalPool.toLocaleString()} pool match`;

        await client.query(
            'INSERT INTO admin_income_logs (type, description, amount) VALUES ($1, $2, $3)',
            ['COMMISSION', logDesc, houseNetCut]
        );

        await client.query('COMMIT');
        return { netWinnings, feeCharged: totalCommission, commissionPercent: commissionRate * 100 };
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

function emitWhotQueueStatus(stake, playerCount) {
    const pc = normalizePlayerCount(playerCount);
    const queuedForTier = waitingPlayers.filter(p =>
        p.gameType === 'whot' &&
        Number(p.stake) === Number(stake) &&
        normalizePlayerCount(p.playerCount) === pc &&
        !p.challengeCode
    );

    const joinedCount = queuedForTier.length;
    const remainingCount = Math.max(1, pc - joinedCount);

    queuedForTier.forEach(entry => {
        const otherWaiters = queuedForTier
            .filter(other => other.username !== entry.username)
            .map(other => ({ username: other.username, cardCount: 0 }));

        const targetSocket = io.sockets.sockets.get(entry.socketId) || io.sockets.sockets.get(activeUserSessions[entry.username]);
        if (targetSocket) {
            targetSocket.emit('whot_queue_status', {
                stake: Number(stake),
                playerCount: pc,
                joinedCount,
                requiredPlayers: pc,
                remainingCount,
                waitingPlayers: otherWaiters
            });
        }
    });
}

function emitWhotState(roomId) {
    const room = activeRooms[roomId];
    if (!room || room.gameType !== 'whot') return;

    room.players.forEach(playerUsername => {
        const opponents = room.players
            .filter(p => p !== playerUsername)
            .map(oppName => ({
                username: oppName,
                cardCount: room.hands[oppName] ? room.hands[oppName].length : 0
            }));
        const primaryOpponent = opponents[0] || { username: 'Opponent', cardCount: 0 };

        const socketId = activeUserSessions[playerUsername];
        if (socketId) {
            io.to(socketId).emit('whot_state_update', {
                roomId,
                stake: room.stake,
                playerCount: room.playerCount || room.players.length,
                players: room.players,
                myHand: room.hands[playerUsername],
                opponents,
                opponentCardCount: primaryOpponent.cardCount,
                opponentName: primaryOpponent.username,
                topCard: room.topCard,
                calledShape: room.calledShape,
                marketCount: room.deck.length,
                turn: room.turn,
                pendingPick: room.pendingPick || 0,
                lastAction: room.lastAction || 'Match started!'
            });
        }
    });
}

function createWhotRoom(roomId, matchedPlayers, numericStake, playerCount) {
    const deck = generateWhotDeck();
    const hands = {};
    const playerUsernames = matchedPlayers.map(p => p.username);

    playerUsernames.forEach(uname => {
        hands[uname] = deck.splice(0, 5);
    });

    let firstCardIdx = deck.findIndex(c => c.shape !== 'whot' && ![1, 2, 8, 14].includes(c.number));
    if (firstCardIdx === -1) firstCardIdx = 0;
    const topCard = deck.splice(firstCardIdx, 1)[0];

    activeRooms[roomId] = {
        gameType: 'whot',
        playerCount,
        players: [...playerUsernames],
        initialPlayers: [...playerUsernames],
        stake: numericStake,
        deck,
        discardPile: [topCard],
        hands,
        topCard,
        calledShape: null,
        turn: playerUsernames[0],
        pendingPick: 0,
        lastAction: `${playerCount}-Player Match started! Top card is ${topCard.shape.toUpperCase()} ${topCard.number}`
    };

    emitWhotState(roomId);
}

// ==========================================
// EMOJI QUESTION (2P & 3P) GAME LOOP
// ==========================================
function clearEqRoomTimer(room) {
    if (room && room.timer) {
        clearTimeout(room.timer);
        room.timer = null;
    }
}

function getEqScoresArray(room) {
    return room.players.map((username, idx) => ({
        username,
        score: room.scores[idx + 1] || 0
    }));
}

function getEqGuesserIndices(room) {
    const indices = [];
    for (let i = 0; i < room.players.length; i++) {
        if (i !== room.setterIndex) indices.push(i);
    }
    return indices;
}

function getEqTotalTurns(room) {
    return room.players.length * 3; // 6 turns for 2P, 9 turns for 3P
}

async function finishEqMatch(roomId) {
    const room = activeRooms[roomId];
    if (!room || room.gameType !== 'emoji-question') return;

    clearEqRoomTimer(room);
    delete activeRooms[roomId];

    const scoresArr = getEqScoresArray(room);
    const maxScore = Math.max(...scoresArr.map(s => s.score));
    const topPlayers = scoresArr.filter(s => s.score === maxScore);

    if (topPlayers.length !== 1) {
        try {
            await refundMatchStakes(room, `Emoji Question (${room.players.length}P) tied - Stake refunded`);
            io.to(roomId).emit('eq:match_over', {
                roomId,
                winnerId: null,
                winnerName: null,
                winner: null,
                reason: 'draw',
                scores: scoresArr
            });
        } catch (err) {
            console.error('Error refunding tied Emoji Question match:', err);
        }
        return;
    }

    const winner = topPlayers[0].username;
    try {
        const payoutInfo = await settleMatchWinner(room, winner, getGameLabel('emoji-question', room.players.length));
        io.to(roomId).emit('eq:match_over', {
            roomId,
            winnerId: winner,
            winnerName: winner,
            winner,
            reason: 'completed',
            scores: scoresArr,
            netWinnings: payoutInfo.netWinnings,
            feeCharged: payoutInfo.feeCharged,
            commissionPercent: payoutInfo.commissionPercent
        });
    } catch (err) {
        console.error('Error settling Emoji Question winner:', err);
    }
}

function advanceEqTurn(roomId) {
    const room = activeRooms[roomId];
    if (!room || room.gameType !== 'emoji-question') return;
    clearEqRoomTimer(room);

    const totalTurns = getEqTotalTurns(room);
    const numPlayers = room.players.length;

    if (room.turnNumber >= totalTurns && room.turnNumber % numPlayers === 0) {
        const scoresArr = getEqScoresArray(room);
        const maxScore = Math.max(...scoresArr.map(s => s.score));
        const topPlayers = scoresArr.filter(s => s.score === maxScore);
        if (topPlayers.length === 1) {
            return finishEqMatch(roomId);
        }
    }

    room.turnNumber += 1;
    room.setterIndex = (room.turnNumber - 1) % numPlayers;
    room.phase = 'SETTING';
    room.chosenEmojis = [];
    room.shuffledEmojis = [];
    room.secretEmoji = null;
    room.guessesByPlayer = {};

    const setterName = room.players[room.setterIndex];
    const guesserIndices = getEqGuesserIndices(room);
    const guesserNames = guesserIndices.map(i => room.players[i]);
    const roundNumber = Math.ceil(room.turnNumber / numPlayers);
    const isSuddenDeath = room.turnNumber > totalTurns;

    io.to(roomId).emit('eq:turn_start', {
        roomId,
        playerCount: numPlayers,
        turnNumber: room.turnNumber,
        roundNumber,
        isSuddenDeath,
        phase: 'SETTING',
        seconds: EQ_SET_SECONDS,
        setterId: setterName,
        setterName,
        guesserId: guesserNames[0] || '',
        guesserName: guesserNames[0] || '',
        guesserNames,
        scores: getEqScoresArray(room),
        emojiPool: EMOJI_POOL
    });

    room.timer = setTimeout(() => {
        if (!activeRooms[roomId] || room.phase !== 'SETTING') return;
        const fallback = getRandomFallbackEmojiSet();
        beginEqGuessPhase(roomId, fallback.emojis, fallback.secretEmoji, true);
    }, EQ_SET_SECONDS * 1000);
}

function beginEqGuessPhase(roomId, emojis, secretEmoji, wasAutoPicked = false) {
    const room = activeRooms[roomId];
    if (!room || room.gameType !== 'emoji-question' || room.phase !== 'SETTING') return;
    clearEqRoomTimer(room);

    room.phase = 'GUESSING';
    room.chosenEmojis = emojis;
    room.secretEmoji = secretEmoji;
    room.shuffledEmojis = shuffleArray(emojis);
    room.guessesByPlayer = {};

    const setterName = room.players[room.setterIndex];
    const guesserNames = getEqGuesserIndices(room).map(i => room.players[i]);

    io.to(roomId).emit('eq:guess_phase', {
        roomId,
        playerCount: room.players.length,
        turnNumber: room.turnNumber,
        phase: 'GUESSING',
        seconds: EQ_GUESS_SECONDS,
        setterId: setterName,
        setterName,
        guesserId: guesserNames[0] || '',
        guesserName: guesserNames[0] || '',
        guesserNames,
        options: room.shuffledEmojis,
        wasAutoPicked
    });

    room.timer = setTimeout(() => {
        if (!activeRooms[roomId] || room.phase !== 'GUESSING') return;
        resolveEqTurn(roomId, true);
    }, EQ_GUESS_SECONDS * 1000);
}

function resolveEqTurn(roomId, timedOut = false) {
    const room = activeRooms[roomId];
    if (!room || room.gameType !== 'emoji-question' || room.phase !== 'GUESSING') return;
    clearEqRoomTimer(room);

    room.phase = 'RESULT';
    const setterPlayerNum = room.setterIndex + 1;
    const setterName = room.players[room.setterIndex];
    const guesserIndices = getEqGuesserIndices(room);
    const guesserNames = guesserIndices.map(i => room.players[i]);

    const correctGuessers = [];
    guesserIndices.forEach(gIdx => {
        const gName = room.players[gIdx];
        const gChoice = room.guessesByPlayer ? room.guessesByPlayer[gName] : null;
        if (gChoice && gChoice === room.secretEmoji) {
            correctGuessers.push(gName);
            room.scores[gIdx + 1] = (room.scores[gIdx + 1] || 0) + 1;
        }
    });

    const anyCorrect = correctGuessers.length > 0;
    if (!anyCorrect) {
        room.scores[setterPlayerNum] = (room.scores[setterPlayerNum] || 0) + 1;
    }

    const pointWinnerName = anyCorrect ? correctGuessers.join(' & ') : setterName;
    const primaryGuessedEmoji = guesserNames.length === 1
        ? (room.guessesByPlayer ? room.guessesByPlayer[guesserNames[0]] || null : null)
        : (correctGuessers[0] || null);

    io.to(roomId).emit('eq:turn_result', {
        roomId,
        turnNumber: room.turnNumber,
        isCorrect: anyCorrect,
        timedOut,
        guessedEmoji: primaryGuessedEmoji,
        guessesByPlayer: room.guessesByPlayer || {},
        correctGuessers,
        secretEmoji: room.secretEmoji,
        pointWinnerId: pointWinnerName,
        pointWinnerName,
        scores: getEqScoresArray(room)
    });

    room.timer = setTimeout(() => {
        if (!activeRooms[roomId]) return;
        advanceEqTurn(roomId);
    }, EQ_RESULT_PAUSE_MS);
}

function startEqMatch(roomId) {
    const room = activeRooms[roomId];
    if (!room || room.gameType !== 'emoji-question') return;
    room.turnNumber = 0;
    room.setterIndex = 0;
    room.phase = 'SETTING';
    room.guessesByPlayer = {};
    room.scores = {};
    room.players.forEach((_, idx) => { room.scores[idx + 1] = 0; });
    advanceEqTurn(roomId);
}

function createRoomFromMatchedPlayers(matchedPlayers, numericStake, gameType, requiredPlayers) {
    const roomId = `${gameType}_room_` + Date.now() + '_' + Math.floor(Math.random() * 1000);
    matchedPlayers.forEach(p => {
        const s = io.sockets.sockets.get(p.socketId);
        if (s) s.join(roomId);
    });

    const playerUsernames = matchedPlayers.map(p => p.username);

    if (gameType === 'whot') {
        createWhotRoom(roomId, matchedPlayers, numericStake, requiredPlayers);
    } else if (gameType === 'emoji-question') {
        activeRooms[roomId] = {
            gameType: 'emoji-question',
            playerCount: requiredPlayers,
            players: [...playerUsernames],
            initialPlayers: [...playerUsernames],
            stake: numericStake,
            turnNumber: 0,
            setterIndex: 0,
            phase: 'SETTING',
            chosenEmojis: [],
            shuffledEmojis: [],
            secretEmoji: null,
            guessesByPlayer: {},
            scores: {},
            timer: null
        };
        startEqMatch(roomId);
    } else {
        const targetEmojis = ['💎', '🔑', '👑', '🪙', '🏆'];
        const targetEmoji = targetEmojis[Math.floor(Math.random() * targetEmojis.length)];
        const winningIndex = Math.floor(Math.random() * 40);

        activeRooms[roomId] = {
            gameType: 'treasure',
            playerCount: requiredPlayers,
            players: [...playerUsernames],
            initialPlayers: [...playerUsernames],
            stake: numericStake,
            targetEmoji,
            winningIndex,
            turn: playerUsernames[0]
        };

        io.to(roomId).emit('match_found', {
            roomId,
            playerCount: requiredPlayers,
            players: [...playerUsernames],
            targetEmoji,
            winningIndex
        });
    }
}

// ==========================================
// 4. SOCKET.IO GAME LOGIC & MANAGEMENT
// ==========================================
io.on('connection', (socket) => {
    console.log(`User connected: ${socket.id}`);

    io.emit('update_online_count', { count: io.engine.clientsCount });

    const broadcastLoungeStats = () => {
        let waitingCounts = {};
        let activeCounts = {};
        let treasure3WaitingCounts = {};
        let treasure3ActiveCounts = {};
        let whot2WaitingCounts = {};
        let whot2ActiveCounts = {};
        let whot3WaitingCounts = {};
        let whot3ActiveCounts = {};
        let eqWaitingCounts = {};
        let eqActiveCounts = {};
        let eq3WaitingCounts = {};
        let eq3ActiveCounts = {};

        waitingPlayers.forEach(p => {
            const pc = normalizePlayerCount(p.playerCount);
            if (p.gameType === 'whot') {
                if (pc === 3) {
                    whot3WaitingCounts[p.stake] = (whot3WaitingCounts[p.stake] || 0) + 1;
                } else {
                    whot2WaitingCounts[p.stake] = (whot2WaitingCounts[p.stake] || 0) + 1;
                }
            } else if (p.gameType === 'emoji-question') {
                if (pc === 3) {
                    eq3WaitingCounts[p.stake] = (eq3WaitingCounts[p.stake] || 0) + 1;
                } else {
                    eqWaitingCounts[p.stake] = (eqWaitingCounts[p.stake] || 0) + 1;
                }
            } else {
                if (pc === 3) {
                    treasure3WaitingCounts[p.stake] = (treasure3WaitingCounts[p.stake] || 0) + 1;
                } else {
                    waitingCounts[p.stake] = (waitingCounts[p.stake] || 0) + 1;
                }
            }
        });

        Object.values(activeRooms).forEach(room => {
            const pc = normalizePlayerCount(room.playerCount || room.players.length);
            if (room.gameType === 'whot') {
                if (pc === 3) {
                    whot3ActiveCounts[room.stake] = (whot3ActiveCounts[room.stake] || 0) + room.players.length;
                } else {
                    whot2ActiveCounts[room.stake] = (whot2ActiveCounts[room.stake] || 0) + room.players.length;
                }
            } else if (room.gameType === 'emoji-question') {
                if (pc === 3) {
                    eq3ActiveCounts[room.stake] = (eq3ActiveCounts[room.stake] || 0) + room.players.length;
                } else {
                    eqActiveCounts[room.stake] = (eqActiveCounts[room.stake] || 0) + room.players.length;
                }
            } else {
                if (pc === 3) {
                    treasure3ActiveCounts[room.stake] = (treasure3ActiveCounts[room.stake] || 0) + room.players.length;
                } else {
                    activeCounts[room.stake] = (activeCounts[room.stake] || 0) + room.players.length;
                }
            }
        });

        io.emit('lounge_stats_update', {
            waitingCounts,
            activeCounts,
            treasure3WaitingCounts,
            treasure3ActiveCounts,
            whotWaitingCounts: whot2WaitingCounts,
            whotActiveCounts: whot2ActiveCounts,
            whot3WaitingCounts,
            whot3ActiveCounts,
            eqWaitingCounts,
            eqActiveCounts,
            eq3WaitingCounts,
            eq3ActiveCounts
        });
    };

    broadcastLoungeStats();

    socket.on('register_session', (data) => {
        const { username } = data;
        if (!username) return;

        if (activeUserSessions[username] && activeUserSessions[username] !== socket.id) {
            io.to(activeUserSessions[username]).emit('force_logout', { 
                message: 'Your account was logged into from another device.' 
            });
        }

        activeUserSessions[username] = socket.id;
        socket.authUsername = username;
    });

    socket.on('create_challenge', (data, callback) => {
        const { username, stake, gameType, playerCount } = data;
        if (!username || !stake || !gameType) return callback({ success: false });

        const requiredPlayers = normalizePlayerCount(playerCount);
        const challengeCode = crypto.randomBytes(6).toString('hex');
        reservedChallenges[challengeCode] = {
            socketId: socket.id,
            hostUsername: username,
            stake: Number(stake),
            gameType,
            playerCount: requiredPlayers,
            joinedPlayers: [{ socketId: socket.id, username }],
            createdAt: Date.now()
        };

        waitingPlayers = waitingPlayers.filter(p => p.username !== username);
        waitingPlayers.push({
            socketId: socket.id,
            username,
            stake: Number(stake),
            gameType,
            playerCount: requiredPlayers,
            challengeCode
        });
        broadcastLoungeStats();

        callback({ success: true, challengeCode, playerCount: requiredPlayers });
    });

    socket.on('accept_challenge', async (data, callback) => {
        const { username, challengeCode } = data;
        const challenge = reservedChallenges[challengeCode];

        if (!challenge) {
            return callback({ success: false, message: 'Challenge link expired or already played.' });
        }

        if (challenge.joinedPlayers.some(p => p.username === username)) {
            return callback({ success: false, message: 'You are already in this challenge room!' });
        }

        const numericStake = challenge.stake;
        const gameType = challenge.gameType;
        const requiredPlayers = normalizePlayerCount(challenge.playerCount);

        const userRes = await pool.query('SELECT balance FROM users WHERE username = $1', [username]);
        if (userRes.rows.length === 0 || parseFloat(userRes.rows[0].balance) < numericStake) {
            return callback({ success: false, needDeposit: true, stake: numericStake, message: 'Insufficient wallet balance. Please deposit.' });
        }

        const activeJoined = challenge.joinedPlayers.filter(p => io.sockets.sockets.get(p.socketId));
        if (activeJoined.length === 0) {
            delete reservedChallenges[challengeCode];
            waitingPlayers = waitingPlayers.filter(p => p.challengeCode !== challengeCode);
            broadcastLoungeStats();
            return callback({ success: false, message: 'Host is no longer waiting in the queue.' });
        }

        challenge.joinedPlayers = [...activeJoined, { socketId: socket.id, username }];

        if (challenge.joinedPlayers.length < requiredPlayers) {
            waitingPlayers.push({
                socketId: socket.id,
                username,
                stake: numericStake,
                gameType,
                playerCount: requiredPlayers,
                challengeCode
            });
            broadcastLoungeStats();
            return callback({
                success: true,
                gameType,
                waitingMore: true,
                joinedCount: challenge.joinedPlayers.length,
                requiredPlayers
            });
        }

        const matchedPlayers = challenge.joinedPlayers.map(p => ({
            socketId: p.socketId,
            username: p.username,
            stake: numericStake,
            gameType,
            playerCount: requiredPlayers
        }));

        delete reservedChallenges[challengeCode];
        waitingPlayers = waitingPlayers.filter(p => p.challengeCode !== challengeCode);

        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            for (const p of matchedPlayers) {
                const pBal = await client.query('SELECT balance FROM users WHERE username = $1 FOR UPDATE', [p.username]);
                if (pBal.rows.length === 0 || parseFloat(pBal.rows[0].balance) < numericStake) {
                    await client.query('ROLLBACK');
                    broadcastLoungeStats();
                    return callback({ success: false, needDeposit: true, stake: numericStake, message: 'A player has insufficient balance to cover stake.' });
                }
            }

            const gameLabel = getGameLabel(gameType, requiredPlayers);

            for (const p of matchedPlayers) {
                await client.query('UPDATE users SET balance = balance - $1 WHERE username = $2', [numericStake, p.username]);
                await client.query(
                    'INSERT INTO transactions (email, type, amount, description) SELECT email, $1, $2, $3 FROM users WHERE username = $4',
                    ['STAKE', numericStake, `Staked ₦${numericStake.toLocaleString()} for ${gameLabel} match`, p.username]
                );
            }

            await client.query('COMMIT');

            createRoomFromMatchedPlayers(matchedPlayers, numericStake, gameType, requiredPlayers);

            callback({ success: true, gameType, playerCount: requiredPlayers });
        } catch (err) {
            await client.query('ROLLBACK');
            console.error('Error accepting challenge:', err);
            callback({ success: false, message: 'Server error starting match.' });
        } finally {
            client.release();
            broadcastLoungeStats();
        }
    });

    socket.on('get_balance', async (data, callback) => {
        const { email, username } = data;
        try {
            let result;
            if (email) {
                result = await pool.query('SELECT balance, referral_earnings, referral_count FROM users WHERE email = $1', [email]);
            }
            if ((!result || result.rows.length === 0) && username) {
                result = await pool.query('SELECT balance, referral_earnings, referral_count FROM users WHERE username = $1', [username]);
            }
            const row = result && result.rows.length > 0 ? result.rows[0] : null;
            const balance = row ? parseFloat(row.balance) : 0;
            const referralEarnings = row && row.referral_earnings ? parseFloat(row.referral_earnings) : 0;
            const referralCount = row && row.referral_count ? parseInt(row.referral_count, 10) : 0;
            callback({ success: true, balance, referralEarnings, referralCount });
        } catch (err) {
            console.error("Error fetching balance from DB:", err);
            callback({ success: false, balance: 0, referralEarnings: 0, referralCount: 0 });
        }
    });

    socket.on('get_leaderboard', async (callback) => {
        try {
            const result = await pool.query(`
                SELECT username, 
                       COALESCE(referral_count, 0) as referral_count, 
                       COALESCE(referral_earnings, 0) as referral_earnings,
                       balance 
                FROM users 
                ORDER BY balance DESC 
                LIMIT 20
            `);
            callback({ success: true, leaderboard: result.rows });
        } catch (err) {
            console.error('Error fetching leaderboard from DB:', err);
            callback({ success: false, leaderboard: [] });
        }
    });

    socket.on('get_user_transactions', async (data, callback) => {
        const { email, username } = data;
        try {
            let result;
            if (email) {
                result = await pool.query("SELECT type, amount, description, TO_CHAR(created_at, 'YYYY-MM-DD HH12:MI:SS AM') AS date FROM transactions WHERE email = $1 ORDER BY id DESC LIMIT 50", [email]);
            }
            if ((!result || result.rows.length === 0) && username) {
                result = await pool.query(`
                    SELECT t.type, t.amount, t.description, TO_CHAR(t.created_at, 'YYYY-MM-DD HH12:MI:SS AM') AS date 
                    FROM transactions t 
                    JOIN users u ON t.email = u.email 
                    WHERE u.username = $1 
                    ORDER BY t.id DESC LIMIT 50
                `, [username]);
            }
            callback({ success: true, transactions: result ? result.rows : [] });
        } catch (err) {
            console.error('Error fetching user transactions from DB:', err);
            callback({ success: false, transactions: [] });
        }
    });

    socket.on('send_email_otp', async (data, callback) => {
        const { email } = data;
        if (!email) {
            return callback({ success: false, message: 'Email address is required.' });
        }

        const verificationCode = Math.floor(100000 + Math.random() * 900000).toString();
        otpStorage[email] = verificationCode;

        try {
            const emailResult = await resend.emails.send({
                from: 'Emoji Treasure Hunt <support@emojitreasurehunt.com>',
                to: [email],
                subject: 'Verify Your Email Address',
                html: `
                    <div style="font-family: Arial, sans-serif; padding: 20px;">
                        <h2>Welcome to Skill Arcade!</h2>
                        <p>Your verification code is:</p>
                        <h1 style="color: #4F46E5; letter-spacing: 2px;">${verificationCode}</h1>
                        <p>Please enter this code in the app to complete your verification.</p>
                    </div>
                `
            });

            if (emailResult.error) {
                console.warn('Resend API restricted delivery, falling back to console log:', emailResult.error);
                console.log(`[TEST MODE OTP] Code for ${email}: ${verificationCode}`);
            }

            callback({ success: true, message: 'Verification code generated successfully!' });
        } catch (err) {
            console.warn('Resend exception, using console fallback:', err);
            console.log(`[TEST MODE OTP] Code for ${email}: ${verificationCode}`);
            callback({ success: true, message: 'Verification code generated successfully!' });
        }
    });

    socket.on('verify_email_otp', (data, callback) => {
        const { email, enteredOtp } = data;
        if (otpStorage[email] && otpStorage[email] === enteredOtp) {
            delete otpStorage[email];
            callback({ success: true });
        } else {
            callback({ success: false, message: 'Invalid or expired verification code.' });
        }
    });

    socket.on('register_user', async (data, callback) => {
        const username = data ? data.username : null;
        const email = data ? (data.email || data.contact) : null;
        const password = data ? data.password : null;
        const referredByRaw = data && data.referredBy ? data.referredBy.trim() : null;

        if (!username || !email || !password) {
            return callback({ success: false, message: 'Missing required registration fields.' });
        }

        try {
            const existing = await pool.query('SELECT id FROM users WHERE username = $1 OR email = $2', [username, email]);
            if (existing.rows.length > 0) {
                return callback({ success: false, message: 'Username or email already exists.' });
            }

            let validReferrer = null;
            if (referredByRaw && referredByRaw.toLowerCase() !== username.toLowerCase()) {
                const refCheck = await pool.query('SELECT username FROM users WHERE LOWER(username) = LOWER($1)', [referredByRaw]);
                if (refCheck.rows.length > 0) {
                    validReferrer = refCheck.rows[0].username;
                }
            }

            const hashedPassword = await bcrypt.hash(password, saltRounds);

            await pool.query(
                `INSERT INTO users (username, email, password, balance, referred_by, referral_earnings, referral_count) VALUES ($1, $2, $3, 0.00, $4, 0.00, 0)`,
                [username, email, hashedPassword, validReferrer]
            );

            if (validReferrer) {
                await pool.query(
                    `UPDATE users SET referral_count = COALESCE(referral_count, 0) + 1 WHERE username = $1`,
                    [validReferrer]
                );
            }

            callback({ success: true, message: 'Registration successful!' });
        } catch (err) {
            console.error('Registration error details:', err);
            callback({ success: false, message: 'Server error during registration.' });
        }
    });

    socket.on('login_user', async (data, callback) => {
        const { username, password } = data;
        try {
            const result = await pool.query('SELECT * FROM users WHERE username = $1', [username]);
            if (result.rows.length === 0) {
                return callback({ success: false, message: 'Invalid username or password.' });
            }

            const user = result.rows[0];
            const match = await bcrypt.compare(password, user.password);
            if (!match) {
                return callback({ success: false, message: 'Invalid username or password.' });
            }

            callback({ 
                success: true, 
                user: { 
                    username: user.username, 
                    email: user.email, 
                    balance: parseFloat(user.balance),
                    referralEarnings: user.referral_earnings ? parseFloat(user.referral_earnings) : 0,
                    referralCount: user.referral_count ? parseInt(user.referral_count, 10) : 0
                } 
            });
        } catch (err) {
            console.error('Login error:', err);
            callback({ success: false, message: 'Server error during login.' });
        }
    });

    socket.on('change_password', async (data, callback) => {
        const { username, oldPassword, newPassword } = data;
        try {
            const result = await pool.query('SELECT password FROM users WHERE username = $1', [username]);
            if (result.rows.length === 0) {
                return callback({ success: false, message: 'User not found.' });
            }

            const isOldMatch = await bcrypt.compare(oldPassword, result.rows[0].password);
            if (!isOldMatch) {
                return callback({ success: false, message: 'Current password is incorrect.' });
            }

            const hashedNewPassword = await bcrypt.hash(newPassword, saltRounds);
            await pool.query('UPDATE users SET password = $1 WHERE username = $2', [hashedNewPassword, username]);
            callback({ success: true, message: 'Password updated successfully!' });
        } catch (err) {
            console.error('Password change error:', err);
            callback({ success: false, message: 'Server error updating password.' });
        }
    });

    socket.on('request_withdrawal', async (data, callback) => {
        const { username, amount, bankName, accountNumber, accountName } = data;

        if (!username || !amount || !bankName || !accountNumber) {
            return callback({ success: false, message: 'Missing withdrawal parameters.' });
        }

        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            let userRes = await client.query('SELECT * FROM users WHERE username = $1 OR email = $1', [username]);
            if (userRes.rows.length === 0) {
                await client.query('ROLLBACK');
                return callback({ success: false, message: `User '${username}' not found. Please log out and log back in.` });
            }

            const dbUser = userRes.rows[0];
            const currentBalance = parseFloat(dbUser.balance);

            if (currentBalance < amount) {
                await client.query('ROLLBACK');
                return callback({ success: false, message: 'Insufficient wallet balance.' });
            }

            await client.query('UPDATE users SET balance = balance - $1 WHERE username = $2', [amount, dbUser.username]);

            await client.query(
                'INSERT INTO withdrawals (username, amount, bank_name, account_number, account_name, status) VALUES ($1, $2, $3, $4, $5, $6)',
                [dbUser.username, amount, bankName, accountNumber, accountName, 'Pending']
            );

            await client.query(
                'INSERT INTO transactions (email, type, amount, description) VALUES ($1, $2, $3, $4)',
                [dbUser.email, 'WITHDRAWAL', amount, `Manual withdrawal request to ${bankName} (${accountNumber})`]
            );

            await client.query('COMMIT');
            callback({ success: true, message: 'Withdrawal request submitted successfully! Expect your payout in 15 mins to 30 mins.' });
        } catch (err) {
            await client.query('ROLLBACK');
            console.error('Manual withdrawal error:', err);
            callback({ success: false, message: 'Server error processing withdrawal.' });
        } finally {
            client.release();
        }
    });

    socket.on('get_pending_withdrawals', async (callback) => {
        try {
            const result = await pool.query("SELECT * FROM withdrawals WHERE status = 'Pending' ORDER BY created_at ASC");
            callback({ success: true, withdrawals: result.rows });
        } catch (err) {
            console.error('Error fetching pending withdrawals:', err);
            callback({ success: false, message: 'Error fetching withdrawal requests.' });
        }
    });

    socket.on('complete_withdrawal', async (data, callback) => {
        const { withdrawalId } = data;
        try {
            await pool.query("UPDATE withdrawals SET status = 'Completed' WHERE id = $1", [withdrawalId]);
            callback({ success: true, message: 'Withdrawal marked as completed.' });
        } catch (err) {
            console.error('Error completing withdrawal:', err);
            callback({ success: false, message: 'Error updating withdrawal status.' });
        }
    });

    socket.on('deny_withdrawal', async (data, callback) => {
        const { withdrawalId } = data;
        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            const wRes = await client.query("SELECT * FROM withdrawals WHERE id = $1 AND status = 'Pending'", [withdrawalId]);
            if (wRes.rows.length === 0) {
                await client.query('ROLLBACK');
                return callback({ success: false, message: 'Withdrawal request not found or already processed.' });
            }

            const withdrawal = wRes.rows[0];
            const { username, amount } = withdrawal;

            await client.query("UPDATE withdrawals SET status = 'Denied' WHERE id = $1", [withdrawalId]);
            await client.query('UPDATE users SET balance = balance + $1 WHERE username = $2', [amount, username]);

            await client.query(
                'INSERT INTO transactions (email, type, amount, description) SELECT email, $1, $2, $3 FROM users WHERE username = $4',
                ['REFUND', amount, `Refunded denied withdrawal #${withdrawalId}`, username]
            );

            await client.query('COMMIT');
            callback({ success: true, message: 'Withdrawal denied and funds refunded to player balance.' });
        } catch (err) {
            await client.query('ROLLBACK');
            console.error('Error denying withdrawal:', err);
            callback({ success: false, message: 'Server error processing denial.' });
        } finally {
            client.release();
        }
    });

    // ==========================================
    // UNIFIED MULTI-GAME QUEUE (2P & 3P FOR ALL GAMES)
    // ==========================================
    socket.on('join_queue', async (data) => {
        const { username, stake, gameType = 'treasure', playerCount = 2 } = data;
        const numericStake = Number(stake);
        const requiredPlayers = normalizePlayerCount(playerCount);

        if (username) {
            activeUserSessions[username] = socket.id;
            socket.authUsername = username;
        }
        
        const userRes = await pool.query('SELECT balance FROM users WHERE username = $1', [username]);
        if (userRes.rows.length === 0 || parseFloat(userRes.rows[0].balance) < numericStake) {
            socket.emit('error_message', { message: 'Insufficient wallet balance.' });
            return;
        }

        waitingPlayers = waitingPlayers.filter(p => p.username !== username && !p.challengeCode);

        const matchingOpponents = waitingPlayers.filter(p =>
            Number(p.stake) === numericStake &&
            p.gameType === gameType &&
            normalizePlayerCount(p.playerCount) === requiredPlayers &&
            !p.challengeCode
        );

        if (matchingOpponents.length >= requiredPlayers - 1) {
            const pickedOpponents = matchingOpponents.slice(0, requiredPlayers - 1);
            const pickedUsernames = new Set(pickedOpponents.map(p => p.username));
            waitingPlayers = waitingPlayers.filter(p => !pickedUsernames.has(p.username));

            const matchedPlayers = [
                ...pickedOpponents,
                { socketId: socket.id, username, stake: numericStake, gameType, playerCount: requiredPlayers }
            ];

            const client = await pool.connect();
            try {
                await client.query('BEGIN');

                for (const p of matchedPlayers) {
                    const pBal = await client.query('SELECT balance FROM users WHERE username = $1 FOR UPDATE', [p.username]);
                    if (pBal.rows.length === 0 || parseFloat(pBal.rows[0].balance) < numericStake) {
                        await client.query('ROLLBACK');
                        broadcastLoungeStats();
                        return;
                    }
                }

                const gameLabel = getGameLabel(gameType, requiredPlayers);

                for (const p of matchedPlayers) {
                    await client.query('UPDATE users SET balance = balance - $1 WHERE username = $2', [numericStake, p.username]);
                    await client.query(
                        'INSERT INTO transactions (email, type, amount, description) SELECT email, $1, $2, $3 FROM users WHERE username = $4',
                        ['STAKE', numericStake, `Staked ₦${numericStake.toLocaleString()} for ${gameLabel} match`, p.username]
                    );
                }

                await client.query('COMMIT');

                createRoomFromMatchedPlayers(matchedPlayers, numericStake, gameType, requiredPlayers);

            } catch (err) {
                await client.query('ROLLBACK');
                console.error('Error starting match queue:', err);
            } finally {
                client.release();
                broadcastLoungeStats();
            }
        } else {
            waitingPlayers.push({ socketId: socket.id, username, stake: numericStake, gameType, playerCount: requiredPlayers });
            if (gameType === 'whot') {
                emitWhotQueueStatus(numericStake, requiredPlayers);
            }
            broadcastLoungeStats();
        }
    });

    // ==========================================
    // EMOJI QUESTION (2P & 3P) EVENTS
    // ==========================================
    socket.on('eq:submit_set', (data) => {
        const { roomId, username, emojis, secretEmoji } = data || {};
        const room = activeRooms[roomId];
        if (!room || room.gameType !== 'emoji-question' || room.phase !== 'SETTING') return;

        const setterName = room.players[room.setterIndex];
        const actorName = username || socket.authUsername;
        if (actorName !== setterName) return;

        if (!Array.isArray(emojis) || emojis.length !== 4) return;
        const cleaned = emojis.map(e => (typeof e === 'string' ? e.trim() : '')).filter(Boolean);
        const uniqueEmojis = [...new Set(cleaned)];
        if (uniqueEmojis.length !== 4) return;

        const chosenSecret = (typeof secretEmoji === 'string' && uniqueEmojis.includes(secretEmoji.trim()))
            ? secretEmoji.trim()
            : uniqueEmojis[0];

        beginEqGuessPhase(roomId, uniqueEmojis, chosenSecret, false);
    });

    socket.on('eq:submit_guess', (data) => {
        const { roomId, username, emoji } = data || {};
        const room = activeRooms[roomId];
        if (!room || room.gameType !== 'emoji-question' || room.phase !== 'GUESSING') return;

        const actorName = username || socket.authUsername;
        const guesserNames = getEqGuesserIndices(room).map(i => room.players[i]);
        if (!guesserNames.includes(actorName)) return;

        const pickedGuess = typeof emoji === 'string' ? emoji.trim() : '';
        if (!pickedGuess || !room.shuffledEmojis.includes(pickedGuess)) return;

        room.guessesByPlayer = room.guessesByPlayer || {};
        room.guessesByPlayer[actorName] = pickedGuess;

        const allGuessersSubmitted = guesserNames.every(gName => Boolean(room.guessesByPlayer[gName]));
        if (allGuessersSubmitted) {
            resolveEqTurn(roomId, false);
        }
    });

    // ==========================================
    // EMOJI TREASURE HUNT (2P & 3P) EVENTS
    // ==========================================
    socket.on('play_turn', (data) => {
        const { roomId, index, decoyEmoji, username } = data;
        const room = activeRooms[roomId];
        if (room && room.gameType === 'treasure') {
            const actor = username || socket.authUsername || room.turn;
            const list = room.players || [];
            const idx = list.indexOf(actor);
            const nextTurn = list.length > 0
                ? list[(idx === -1 ? 0 : idx + 1) % list.length]
                : null;
            if (nextTurn) room.turn = nextTurn;
            socket.to(roomId).emit('opponent_played', { index, decoyEmoji, nextTurn });
        }
    });

    socket.on('player_won', async (data) => {
        const { roomId, winner } = data;
        const room = activeRooms[roomId];
        if (room && room.gameType === 'treasure') {
            delete activeRooms[roomId];
            try {
                const label = getGameLabel('treasure', room.playerCount || room.players.length);
                const payoutInfo = await settleMatchWinner(room, winner, label);
                io.to(roomId).emit('game_over', { 
                    winner, 
                    reason: 'treasure_found', 
                    netWinnings: payoutInfo.netWinnings, 
                    feeCharged: payoutInfo.feeCharged,
                    commissionPercent: payoutInfo.commissionPercent
                });
            } catch (err) {
                console.error('Error processing winner payout:', err);
            } finally {
                broadcastLoungeStats();
            }
        }
    });

    socket.on('match_timeout', async (data) => {
        const { roomId } = data;
        const room = activeRooms[roomId];
        if (room) {
            delete activeRooms[roomId];

            const client = await pool.connect();
            try {
                await client.query('BEGIN');

                for (const username of room.players) {
                    const stake = room.stake;
                    await client.query('UPDATE users SET balance = balance + $1 WHERE username = $2', [stake, username]);
                    await client.query(
                        'INSERT INTO transactions (email, type, amount, description) SELECT email, $1, $2, $3 FROM users WHERE username = $4',
                        ['REFUND', stake, `Match timed out (Draw) - Stake refunded`, username]
                    );
                }

                await client.query('COMMIT');
                io.to(roomId).emit('game_over', { winner: null, reason: 'timeout' });
            } catch (err) {
                await client.query('ROLLBACK');
                console.error('Error processing match timeout refunds:', err);
            } finally {
                client.release();
                broadcastLoungeStats();
            }
        }
    });

    // ==========================================
    // NAIJA WHOT (2P & 3P) EVENTS & TIMEOUT
    // ==========================================
    socket.on('whot_play_card', async (data) => {
        const { roomId, username, cardIndex, chosenShape } = data;
        const room = activeRooms[roomId];
        if (!room || room.gameType !== 'whot') return;
        if (room.turn !== username) return;

        const playerHand = room.hands[username];
        if (!playerHand || cardIndex < 0 || cardIndex >= playerHand.length) return;

        const card = playerHand[cardIndex];
        const nextOpponent = getNextWhotPlayer(room, username, 0);

        if (room.pendingPick > 0) {
            socket.emit('whot_invalid_move', { message: `You must draw ${room.pendingPick} cards from the market!` });
            return;
        }

        let isValid = false;
        if (card.shape === 'whot') {
            isValid = true;
        } else if (room.calledShape) {
            isValid = (card.shape === room.calledShape);
        } else {
            isValid = (card.shape === room.topCard.shape || card.number === room.topCard.number);
        }

        if (!isValid) {
            socket.emit('whot_invalid_move', { message: 'Card does not match shape or number!' });
            return;
        }

        playerHand.splice(cardIndex, 1);
        room.topCard = card;
        room.discardPile.push(card);
        room.calledShape = null;

        if (playerHand.length === 0) {
            delete activeRooms[roomId];
            try {
                const label = getGameLabel('whot', room.playerCount || room.players.length);
                const payoutInfo = await settleMatchWinner(room, username, label);
                io.to(roomId).emit('whot_game_over', {
                    winner: username,
                    reason: 'cards_finished',
                    netWinnings: payoutInfo.netWinnings,
                    feeCharged: payoutInfo.feeCharged,
                    commissionPercent: payoutInfo.commissionPercent
                });
            } catch (err) {
                console.error('Error settling Whot winner:', err);
            } finally {
                broadcastLoungeStats();
            }
            return;
        }

        if (card.shape === 'whot') {
            const validShapes = ['circle', 'triangle', 'cross', 'square', 'star'];
            const shapeToCall = validShapes.includes(chosenShape) ? chosenShape : 'circle';
            room.calledShape = shapeToCall;
            room.turn = nextOpponent;
            room.lastAction = `${username} played WHOT 20 and called ${shapeToCall.toUpperCase()}!`;
        } else if (card.number === 1) {
            room.turn = username;
            room.lastAction = `${username} played HOLD ON (1)! ${username} plays again!`;
        } else if (card.number === 8) {
            if (room.players.length >= 3) {
                const afterSkip = getNextWhotPlayer(room, username, 1);
                room.turn = afterSkip;
                room.lastAction = `${username} played SUSPENSION (8)! ${nextOpponent} is skipped → ${afterSkip}'s turn!`;
            } else {
                room.turn = username;
                room.lastAction = `${username} played SUSPENSION (8)! ${nextOpponent} is skipped!`;
            }
        } else if (card.number === 2) {
            room.pendingPick = 2;
            room.turn = nextOpponent;
            room.lastAction = `${username} played PICK TWO (2)! ${nextOpponent} must draw 2 cards!`;
        } else if (card.number === 14) {
            if (room.players.length >= 3) {
                const otherPlayers = room.players.filter(p => p !== username);
                otherPlayers.forEach(opp => {
                    const drawn = drawFromWhotDeck(room, 1);
                    if (drawn.length > 0 && room.hands[opp]) {
                        room.hands[opp].push(...drawn);
                    }
                });
                room.pendingPick = 0;
                room.turn = username;
                room.lastAction = `${username} played GENERAL MARKET (14)! All rivals drew 1 card; ${username} plays again!`;
            } else {
                room.pendingPick = 1;
                room.turn = nextOpponent;
                room.lastAction = `${username} played GENERAL MARKET (14)! ${nextOpponent} must draw 1 card!`;
            }
        } else {
            room.turn = nextOpponent;
            room.lastAction = `${username} played ${card.shape.toUpperCase()} ${card.number}.`;
        }

        emitWhotState(roomId);
    });

    socket.on('whot_draw_card', (data) => {
        const { roomId, username } = data;
        const room = activeRooms[roomId];
        if (!room || room.gameType !== 'whot') return;
        if (room.turn !== username) return;

        const nextOpponent = getNextWhotPlayer(room, username, 0);
        const drawCount = room.pendingPick > 0 ? room.pendingPick : 1;

        const drawnCards = drawFromWhotDeck(room, drawCount);
        if (drawnCards.length > 0) {
            room.hands[username].push(...drawnCards);
        }

        room.pendingPick = 0;
        room.turn = nextOpponent;
        room.lastAction = `${username} drew ${drawCount} card${drawCount > 1 ? 's' : ''} from the market.`;

        emitWhotState(roomId);
    });

    socket.on('whot_turn_timeout', (data) => {
        const { roomId, username } = data;
        const room = activeRooms[roomId];
        if (!room || room.gameType !== 'whot') return;
        if (room.turn !== username) return;

        const nextOpponent = getNextWhotPlayer(room, username, 0);
        const drawCount = room.pendingPick > 0 ? room.pendingPick : 1;
        const drawnCards = drawFromWhotDeck(room, drawCount);
        if (drawnCards.length > 0) {
            room.hands[username].push(...drawnCards);
        }
        room.pendingPick = 0;
        room.turn = nextOpponent;
        room.lastAction = `⏱️ ${username} timed out! Auto-drew ${drawCount} card${drawCount > 1 ? 's' : ''}. Turn passed to ${nextOpponent}.`;
        emitWhotState(roomId);
    });

    socket.on('leave_queue', (data) => {
        const { username } = data;
        const removedWhot = waitingPlayers.filter(p => p.username === username && p.gameType === 'whot');
        waitingPlayers = waitingPlayers.filter(p => p.username !== username);
        for (const [code, chal] of Object.entries(reservedChallenges)) {
            if (chal.hostUsername === username) {
                delete reservedChallenges[code];
            } else if (Array.isArray(chal.joinedPlayers)) {
                chal.joinedPlayers = chal.joinedPlayers.filter(p => p.username !== username);
            }
        }
        removedWhot.forEach(entry => emitWhotQueueStatus(entry.stake, entry.playerCount));
        broadcastLoungeStats();
    });

    // ==========================================
    // ADMIN & SUPPORT HANDLERS
    // ==========================================
    socket.on('get_house_revenue', async (callback) => {
        try {
            const sumRes = await pool.query('SELECT SUM(amount) AS total FROM admin_income_logs');
            let totalRevenue = sumRes.rows[0].total ? parseFloat(sumRes.rows[0].total) : 0;

            const logsRes = await pool.query(`
                SELECT type, description, amount, 
                TO_CHAR(created_at, 'YYYY-MM-DD HH12:MI:SS AM') AS date 
                FROM admin_income_logs ORDER BY id DESC LIMIT 50
            `);
            
            callback({
                revenue: totalRevenue,
                incomeLogs: logsRes.rows,
                withdrawalLogs: withdrawalLogs
            });
        } catch (err) {
            console.error('Error fetching house revenue from DB:', err);
            callback({ revenue: 0, incomeLogs: [], withdrawalLogs: [] });
        }
    });

    socket.on('admin_withdraw', async (data, callback) => {
        const { amount, bankName, accountNumber } = data;
        try {
            const sumRes = await pool.query('SELECT SUM(amount) AS total FROM admin_income_logs');
            let currentRevenue = sumRes.rows[0].total ? parseFloat(sumRes.rows[0].total) : 0;

            if (amount > currentRevenue) {
                callback({ success: false, message: 'Insufficient house revenue balance.' });
                return;
            }

            const bankListStr = await makeHttpsRequest({
                hostname: 'api.paystack.co',
                path: '/bank?country=nigeria',
                method: 'GET',
                headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` }
            });
            const bankList = JSON.parse(bankListStr);
            const bankObj = bankList.data.find(b => b.name === bankName);
            
            if (!bankObj) {
                return callback({ success: false, message: 'Invalid bank name recognized by Paystack.' });
            }

            const recipientStr = await makeHttpsRequest({
                hostname: 'api.paystack.co',
                path: '/transferrecipient',
                method: 'POST',
                headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`, 'Content-Type': 'application/json' }
            }, JSON.stringify({
                type: 'nuban',
                name: 'Admin Payout',
                account_number: accountNumber,
                bank_code: bankObj.code,
                currency: 'NGN'
            }));
            
            const recipientData = JSON.parse(recipientStr);
            if (!recipientData.status) {
                return callback({ success: false, message: 'Paystack Account Error: ' + recipientData.message });
            }
            const recipientCode = recipientData.data.recipient_code;

            const transferStr = await makeHttpsRequest({
                hostname: 'api.paystack.co',
                path: '/transfer',
                method: 'POST',
                headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`, 'Content-Type': 'application/json' }
            }, JSON.stringify({
                source: 'balance',
                amount: amount * 100,
                recipient: recipientCode,
                reason: 'Admin Platform Withdrawal'
            }));
            
            const transferData = JSON.parse(transferStr);

            if (!transferData.status) {
                return callback({ success: false, message: 'Transfer Failed: ' + transferData.message });
            }

            await pool.query(
                'INSERT INTO admin_income_logs (type, description, amount) VALUES ($1, $2, $3)',
                ['WITHDRAWAL', `Withdrawn to ${bankName} (${accountNumber}) via API`, -amount]
            );

            withdrawalLogs.unshift({
                amount,
                bankName,
                accountNumber,
                date: new Date().toLocaleString()
            });

            const updatedSumRes = await pool.query('SELECT SUM(amount) AS total FROM admin_income_logs');
            let newRevenue = updatedSumRes.rows[0].total ? parseFloat(updatedSumRes.rows[0].total) : 0;

            callback({ success: true, message: `Successfully withdrew ₦${amount.toLocaleString()} to ${bankName}. Check your bank app!`, newRevenue });
        } catch (err) {
            console.error('Error processing admin withdrawal:', err);
            callback({ success: false, message: 'Server error processing live Paystack withdrawal.' });
        }
    });

    socket.on('submit_support_ticket', (data, callback) => {
        const ticketId = 'TICK_' + Math.floor(1000 + Math.random() * 9000);
        supportTickets.unshift({
            id: ticketId,
            username: data.username,
            category: data.category,
            message: data.message,
            status: 'Pending',
            date: new Date().toLocaleString()
        });
        callback({ success: true, ticketId });
    });

    socket.on('get_support_tickets', (callback) => {
        callback({ tickets: supportTickets });
    });

    socket.on('resolve_ticket', (ticketId, callback) => {
        const ticket = supportTickets.find(t => t.id === ticketId);
        if (ticket) {
            ticket.status = 'Resolved';
            callback({ success: true });
        } else {
            callback({ success: false });
        }
    });

    socket.on('send_chat_message', (data) => {
        const { username, message, room } = data;
        if (!username || !message || message.trim() === '') return;

        const chatPayload = {
            username: username,
            message: message.trim(),
            room: room || 'treasure',
            time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        };

        io.emit('receive_chat_message', chatPayload);
    });

    socket.on('disconnect', async () => {
        const removedWhot = waitingPlayers.filter(p => p.socketId === socket.id && p.gameType === 'whot');
        waitingPlayers = waitingPlayers.filter(p => p.socketId !== socket.id);
        removedWhot.forEach(entry => emitWhotQueueStatus(entry.stake, entry.playerCount));

        if (socket.authUsername) {
            for (const [code, chal] of Object.entries(reservedChallenges)) {
                if (chal.hostUsername === socket.authUsername) {
                    delete reservedChallenges[code];
                } else if (Array.isArray(chal.joinedPlayers)) {
                    chal.joinedPlayers = chal.joinedPlayers.filter(p => p.username !== socket.authUsername);
                }
            }

            for (const [roomId, room] of Object.entries(activeRooms)) {
                if (room.players.includes(socket.authUsername)) {
                    if (room.gameType === 'whot' && room.players.length >= 3) {
                        const nextTurn = room.turn === socket.authUsername
                            ? getNextWhotPlayer(room, socket.authUsername, 0)
                            : room.turn;
                        room.players = room.players.filter(p => p !== socket.authUsername);
                        delete room.hands[socket.authUsername];
                        room.pendingPick = 0;
                        room.turn = nextTurn;
                        room.lastAction = `⚠️ ${socket.authUsername} disconnected and forfeited! Remaining 2 players continue for the full pot.`;
                        emitWhotState(roomId);
                        continue;
                    }

                    if (room.gameType === 'treasure' && room.players.length >= 3) {
                        const nextTurn = room.turn === socket.authUsername
                            ? room.players[(room.players.indexOf(socket.authUsername) + 1) % room.players.length]
                            : room.turn;
                        room.players = room.players.filter(p => p !== socket.authUsername);
                        room.turn = nextTurn;
                        io.to(roomId).emit('player_left_room', { username: socket.authUsername, nextTurn });
                        continue;
                    }

                    const winner = room.players.find(p => p !== socket.authUsername);
                    clearEqRoomTimer(room);
                    delete activeRooms[roomId];
                    try {
                        if (room.gameType === 'whot') {
                            const label = `Naija Whot (${room.playerCount || 2}P - Opponent Disconnected)`;
                            const payoutInfo = await settleMatchWinner(room, winner, label);
                            io.to(roomId).emit('whot_game_over', {
                                winner,
                                reason: 'opponent_disconnected',
                                netWinnings: payoutInfo.netWinnings,
                                feeCharged: payoutInfo.feeCharged,
                                commissionPercent: payoutInfo.commissionPercent
                            });
                        } else if (room.gameType === 'emoji-question') {
                            const payoutInfo = await settleMatchWinner(room, winner, 'Emoji Question (Opponent Disconnected)');
                            io.to(roomId).emit('eq:match_over', {
                                roomId,
                                winnerId: winner,
                                winnerName: winner,
                                winner,
                                reason: 'opponent_disconnected',
                                forfeit: true,
                                scores: getEqScoresArray(room),
                                netWinnings: payoutInfo.netWinnings,
                                feeCharged: payoutInfo.feeCharged,
                                commissionPercent: payoutInfo.commissionPercent
                            });
                        }
                    } catch (e) {
                        console.error('Error settling disconnect forfeit:', e);
                    }
                }
            }
        }

        if (socket.authUsername && activeUserSessions[socket.authUsername] === socket.id) {
            delete activeUserSessions[socket.authUsername];
        }
        io.emit('update_online_count', { count: io.engine.clientsCount });
        broadcastLoungeStats();
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`Server running live with PostgreSQL connected on port ${PORT}`);
});