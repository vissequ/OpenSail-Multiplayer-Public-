const WebSocket = require('ws');
const express = require('express');
const path = require('path');
const { Pool } = require('pg');
const bcrypt = require('bcrypt');
const session = require('express-session');
const connectPgSimple = require('connect-pg-simple')(session);

const app = express();
const httpServer = app.listen(process.env.PORT || 8080);
const server = new WebSocket.Server({ server: httpServer });

const players = new Map();
const BOAT_RADIUS = 40;

const islands = [
    { x: 1250, z: -750, radius: 150 * 15 },
    { x: 15000, z: 15000, radius: 150 * 19 },
    { x: -5000, z: -5000, radius: 150 * 19.5 }
];

const pool = new Pool({
    connectionString: process.env.DATABASE_URL
});

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.urlencoded({ extended: true }));
app.use(session({
    store: new connectPgSimple({
        pool: pool,
        tableName: 'sessions'
    }),
    secret: process.env.SESSION_SECRET || 'your-secret-key',
    resave: false,
    saveUninitialized: false,
    cookie: { maxAge: 30 * 24 * 60 * 60 * 1000 }
}));

// Table setup
(async () => {
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS players (
                id SERIAL PRIMARY KEY,
                email VARCHAR(255) UNIQUE NOT NULL,
                money INTEGER DEFAULT 0 CHECK (money >= 0),
                owns_yacht BOOLEAN DEFAULT FALSE,
                owns_jetski BOOLEAN DEFAULT FALSE,
                owns_speedboat BOOLEAN DEFAULT FALSE,
                miles_sailed INTEGER DEFAULT 0 CHECK (miles_sailed >= 0),
                minutes_played INTEGER DEFAULT 0 CHECK (minutes_played >= 0),
                twitter_id VARCHAR(255) UNIQUE
            );
        `);
        console.log('Players table created or already exists');

        await pool.query(`
            ALTER TABLE players 
            ADD COLUMN IF NOT EXISTS username VARCHAR(255) UNIQUE NOT NULL DEFAULT 'temp_user',
            ADD COLUMN IF NOT EXISTS password VARCHAR(255) NOT NULL DEFAULT 'temp';
        `);
        console.log('Username and password columns added');

        await pool.query(`
            UPDATE players 
            SET username = 'temp_' || id::text 
            WHERE username = 'temp_user';
        `);
        console.log('Updated existing usernames');

        await pool.query(`
            CREATE TABLE IF NOT EXISTS sessions (
                sid VARCHAR NOT NULL COLLATE "default" PRIMARY KEY,
                sess JSON NOT NULL,
                expire TIMESTAMP(6) NOT NULL
            ) WITH (OIDS=FALSE);
        `);
        console.log('Sessions table created or already exists');

        const result = await pool.query('SELECT id, username, email FROM players');
        console.log('Current players:', result.rows);
    } catch (err) {
        console.error('Error updating players or sessions table:', err.stack);
    }
})();

// Routes
app.get('/signup', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'signup.html'));
});

app.post('/signup', async (req, res) => {
    const { username, email, password } = req.body;
    try {
        const hashedPassword = await bcrypt.hash(password, 10);
        await pool.query(
            'INSERT INTO players (username, email, password) VALUES ($1, $2, $3)',
            [username, email, hashedPassword]
        );
        res.redirect('/login');
    } catch (err) {
        console.error('Signup error:', err.stack);
        res.send('Error: Username or email already taken.');
    }
});

app.get('/login', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.post('/login', async (req, res) => {
    const { username, password } = req.body;
    try {
        console.log(`Login attempt for: ${username}`);
        const result = await pool.query(
            'SELECT * FROM players WHERE username = $1 OR email = $1',
            [username]
        );
        console.log('Found user:', result.rows);
        const user = result.rows[0];
        if (user) {
            const match = await bcrypt.compare(password, user.password);
            console.log('Password match:', match);
            if (match) {
                req.session.userId = user.id;
                console.log(`Session set for user ID: ${user.id}`);
                res.redirect('/');
            } else {
                res.send('Invalid username or password.');
            }
        } else {
            res.send('Invalid username or password.');
        }
    } catch (err) {
        console.error('Login error:', err.stack);
        res.send('Error logging in.');
    }
});

app.get('/', (req, res) => {
    if (!req.session.userId) {
        res.redirect('/login');
    } else {
        res.sendFile(path.join(__dirname, 'public', 'index.html'));
    }
});

app.get('/username', async (req, res) => {
    if (req.session.userId) {
        try {
            const result = await pool.query('SELECT username FROM players WHERE id = $1', [req.session.userId]);
            if (result.rows[0]) {
                res.json({ username: result.rows[0].username });
            } else {
                res.json({ username: null });
            }
        } catch (err) {
            console.error('Error fetching username:', err.stack);
            res.status(500).json({ error: 'Server error' });
        }
    } else {
        res.json({ username: null });
    }
});

// Spawn position function
function getRandomSpawnPosition() {
    const spawnArea = { minX: -10000, maxX: 10000, minZ: -10000, maxZ: 10000 };
    const maxAttempts = 50;
    let attempts = 0;

    while (attempts < maxAttempts) {
        const x = Math.random() * (spawnArea.maxX - spawnArea.minX) + spawnArea.minX;
        const z = Math.random() * (spawnArea.maxZ - spawnArea.minZ) + spawnArea.minZ;
        const position = { x, y: 10, z };

        let valid = true;
        for (const island of islands) {
            const dx = position.x - island.x;
            const dz = position.z - island.z;
            const distance = Math.sqrt(dx * dx + dz * dz);
            if (distance < BOAT_RADIUS + island.radius) {
                valid = false;
                break;
            }
        }

        for (const [id, player] of players) {
            const dx = position.x - player.position.x;
            const dz = position.z - player.position.z;
            const distance = Math.sqrt(dx * dx + dz * dz);
            if (distance < BOAT_RADIUS * 2) {
                valid = false;
                console.log(`Overlap detected with player ${id} at (${player.position.x}, ${player.position.z})`);
                break;
            }
        }

        if (valid) {
            console.log(`Valid spawn position found after ${attempts + 1} attempts: (${position.x.toFixed(2)}, ${position.z.toFixed(2)})`);
            return position;
        }
        attempts++;
    }

    console.warn('Could not find valid spawn position, using fallback');
    return { x: -8000, y: 10, z: -8000 };
}

// WebSocket logic
server.on('connection', async (socket) => {
    const socketId = Date.now().toString() + Math.random().toString(36).substr(2, 9);
    console.log(`Player ${socketId} connected`);

    const spawnPosition = getRandomSpawnPosition();
    let username = `Player_${socketId.substr(-4)}`; // Default until client sends it

    players.set(socketId, {
        socket,
        username,
        position: spawnPosition,
        rotation: { x: 0, y: 0, z: 0 }
    });

    const initData = {
        type: 'init',
        socketId,
        players: Array.from(players.entries()).map(([id, player]) => ({
            socketId: id,
            username: player.username,
            position: player.position,
            rotation: player.rotation
        }))
    };
    socket.send(JSON.stringify(initData));

    broadcastPlayerCount();

    setTimeout(() => {
        broadcast({
            type: 'playerJoined',
            socketId,
            username: players.get(socketId).username,
            position: players.get(socketId).position,
            rotation: players.get(socketId).rotation
        }, socket);
    }, 100);

    socket.on('message', (message) => {
        try {
            const data = JSON.parse(message);
            console.log(`Received message from ${socketId}:`, data);

            if (data.type === 'setUsername') {
                username = data.username || username; // Update from client
                players.get(socketId).username = username;
                console.log(`Username set for ${socketId} to ${username}`);
                broadcast({
                    type: 'playerJoined', // Re-broadcast with updated username
                    socketId,
                    username,
                    position: players.get(socketId).position,
                    rotation: players.get(socketId).rotation
                }, socket);
            } else if (data.type === 'chat') {
                console.log(`Broadcasting chat message from ${players.get(socketId).username}: ${data.message}`);
                broadcast({
                    type: 'chat',
                    username: players.get(socketId).username,
                    message: data.message
                });
            } else if (data.type === 'update') {
                const player = players.get(socketId);
                const newPosition = data.position;
                const newRotation = data.rotation;

                let canMove = true;
                for (const [otherId, otherPlayer] of players) {
                    if (otherId === socketId) continue;

                    const dx = newPosition.x - otherPlayer.position.x;
                    const dz = newPosition.z - otherPlayer.position.z;
                    const distance = Math.sqrt(dx * dx + dz * dz);

                    if (distance < BOAT_RADIUS * 2) {
                        canMove = false;
                        console.log(`Collision detected between ${socketId} and ${otherId}`);
                        break;
                    }
                }

                for (const island of islands) {
                    const dx = newPosition.x - island.x;
                    const dz = newPosition.z - island.z;
                    const distance = Math.sqrt(dx * dx + dz * dz);
                    if (distance < BOAT_RADIUS + island.radius) {
                        canMove = false;
                        console.log(`Collision with island at (${island.x}, ${island.z})`);
                        break;
                    }
                }

                if (canMove) {
                    player.position = newPosition;
                    player.rotation = newRotation;
                } else {
                    newPosition.x = player.position.x;
                    newPosition.z = player.position.z;
                }

                broadcast({
                    type: 'update',
                    socketId,
                    position: newPosition,
                    rotation: newRotation
                }, socket);
            }
        } catch (e) {
            console.error(`Error processing message from ${socketId}:`, e);
        }
    });

    socket.on('close', () => {
        console.log(`Player ${socketId} disconnected`);
        players.delete(socketId);
        broadcast({
            type: 'playerLeft',
            socketId
        });
        broadcastPlayerCount();
    });
});

function broadcast(data, excludeSocket = null) {
    server.clients.forEach((client) => {
        if (client !== excludeSocket && client.readyState === WebSocket.OPEN) {
            console.log(`Broadcasting to client:`, JSON.stringify(data));
            client.send(JSON.stringify(data));
        }
    });
}

function broadcastPlayerCount() {
    const countData = {
        type: 'playerCount',
        count: players.size
    };
    console.log('Broadcasting player count:', JSON.stringify(countData));
    broadcast(countData);
}

console.log('Server running on port', process.env.PORT || 8080);

// const WebSocket = require('ws');
// const express = require('express');
// const path = require('path');
// const { Pool } = require('pg');
// const bcrypt = require('bcrypt');
// const session = require('express-session');
// const connectPgSimple = require('connect-pg-simple')(session);

// const app = express();
// const httpServer = app.listen(process.env.PORT || 8080);
// const server = new WebSocket.Server({ server: httpServer });

// const players = new Map();
// const BOAT_RADIUS = 40;
// let islands = [];

// const pool = new Pool({
//     connectionString: process.env.DATABASE_URL
// });

// app.use(express.static(path.join(__dirname, 'public')));
// app.use(express.urlencoded({ extended: true }));
// app.use(session({
//     store: new connectPgSimple({
//         pool: pool,
//         tableName: 'sessions'
//     }),
//     secret: process.env.SESSION_SECRET || 'your-secret-key',
//     resave: false,
//     saveUninitialized: false,
//     cookie: { maxAge: 30 * 24 * 60 * 60 * 1000 }
// }));

// (async () => {
//     try {
//         await pool.query(`
//             CREATE TABLE IF NOT EXISTS players (
//                 id SERIAL PRIMARY KEY,
//                 email VARCHAR(255) UNIQUE NOT NULL,
//                 money INTEGER DEFAULT 0 CHECK (money >= 0),
//                 owns_yacht BOOLEAN DEFAULT FALSE,
//                 owns_jetski BOOLEAN DEFAULT FALSE,
//                 owns_speedboat BOOLEAN DEFAULT FALSE,
//                 miles_sailed INTEGER DEFAULT 0 CHECK (miles_sailed >= 0),
//                 minutes_played INTEGER DEFAULT 0 CHECK (minutes_played >= 0),
//                 twitter_id VARCHAR(255) UNIQUE
//             );
//         `);
//         console.log('Players table created or already exists');

//         await pool.query(`
//             ALTER TABLE players 
//             ADD COLUMN IF NOT EXISTS username VARCHAR(255) UNIQUE NOT NULL DEFAULT 'temp_user',
//             ADD COLUMN IF NOT EXISTS password VARCHAR(255) NOT NULL DEFAULT 'temp';
//         `);
//         console.log('Username and password columns added');

//         await pool.query(`
//             UPDATE players 
//             SET username = 'temp_' || id::text 
//             WHERE username = 'temp_user';
//         `);
//         console.log('Updated existing usernames');

//         await pool.query(`
//             CREATE TABLE IF NOT EXISTS sessions (
//                 sid VARCHAR NOT NULL COLLATE "default" PRIMARY KEY,
//                 sess JSON NOT NULL,
//                 expire TIMESTAMP(6) NOT NULL
//             ) WITH (OIDS=FALSE);
//         `);
//         console.log('Sessions table created or already exists');

//         const result = await pool.query('SELECT id, username, email FROM players');
//         console.log('Current players:', result.rows);
//     } catch (err) {
//         console.error('Error updating players or sessions table:', err.stack);
//     }
// })();

// // Routes
// app.get('/signup', (req, res) => {
//     res.sendFile(path.join(__dirname, 'public', 'signup.html'));
// });

// app.post('/signup', async (req, res) => {
//     const { username, email, password } = req.body;
//     try {
//         const hashedPassword = await bcrypt.hash(password, 10);
//         await pool.query(
//             'INSERT INTO players (username, email, password) VALUES ($1, $2, $3)',
//             [username, email, hashedPassword]
//         );
//         res.redirect('/login');
//     } catch (err) {
//         console.error('Signup error:', err.stack);
//         res.send('Error: Username or email already taken.');
//     }
// });

// app.get('/login', (req, res) => {
//     res.sendFile(path.join(__dirname, 'public', 'login.html'));
// });

// app.post('/login', async (req, res) => {
//     const { username, password } = req.body;
//     try {
//         console.log(`Login attempt for: ${username}`);
//         const result = await pool.query(
//             'SELECT * FROM players WHERE username = $1 OR email = $1',
//             [username]
//         );
//         console.log('Found user:', result.rows);
//         const user = result.rows[0];
//         if (user) {
//             const match = await bcrypt.compare(password, user.password);
//             console.log('Password match:', match);
//             if (match) {
//                 req.session.userId = user.id;
//                 console.log(`Session set for user ID: ${user.id}`);
//                 res.redirect('/');
//             } else {
//                 res.send('Invalid username or password.');
//             }
//         } else {
//             res.send('Invalid username or password.');
//         }
//     } catch (err) {
//         console.error('Login error:', err.stack);
//         res.send('Error logging in.');
//     }
// });

// app.get('/', (req, res) => {
//     if (!req.session.userId) {
//         res.redirect('/login');
//     } else {
//         res.sendFile(path.join(__dirname, 'public', 'index.html'));
//     }
// });

// app.get('/username', async (req, res) => {
//     if (req.session.userId) {
//         try {
//             const result = await pool.query('SELECT username FROM players WHERE id = $1', [req.session.userId]);
//             if (result.rows[0]) {
//                 res.json({ username: result.rows[0].username });
//             } else {
//                 res.json({ username: null });
//             }
//         } catch (err) {
//             console.error('Error fetching username:', err.stack);
//             res.status(500).json({ error: 'Server error' });
//         }
//     } else {
//         res.json({ username: null });
//     }
// });

// function getRandomSpawnPosition() {
//     const spawnArea = { minX: -10000, maxX: 10000, minZ: -10000, maxZ: 10000 };
//     const maxAttempts = 50;
//     let attempts = 0;

//     while (attempts < maxAttempts) {
//         const x = Math.random() * (spawnArea.maxX - spawnArea.minX) + spawnArea.minX;
//         const z = Math.random() * (spawnArea.maxZ - spawnArea.minZ) + spawnArea.minZ;
//         const position = { x, y: 10, z };

//         let valid = true;
//         for (const island of islands) {
//             const dx = position.x - island.x;
//             const dz = position.z - island.z;
//             const distance = Math.sqrt(dx * dx + dz * dz);
//             if (distance < BOAT_RADIUS + island.radius) {
//                 valid = false;
//                 break;
//             }
//         }

//         for (const [id, player] of players) {
//             const dx = position.x - player.position.x;
//             const dz = position.z - player.position.z;
//             const distance = Math.sqrt(dx * dx + dz * dz);
//             if (distance < BOAT_RADIUS * 2) {
//                 valid = false;
//                 console.log(`Overlap detected with player ${id} at (${player.position.x}, ${player.position.z})`);
//                 break;
//             }
//         }

//         if (valid) {
//             console.log(`Valid spawn position found after ${attempts + 1} attempts: (${position.x.toFixed(2)}, ${position.z.toFixed(2)})`);
//             return position;
//         }
//         attempts++;
//     }

//     console.warn('Could not find valid spawn position, using fallback');
//     return { x: -8000, y: 10, z: -8000 };
// }

// server.on('connection', async (socket) => {
//     const socketId = Date.now().toString() + Math.random().toString(36).substr(2, 9);
//     console.log(`Player ${socketId} connected`);

//     const spawnPosition = getRandomSpawnPosition();
//     let username = `Player_${socketId.substr(-4)}`;

//     players.set(socketId, {
//         socket,
//         username,
//         position: spawnPosition,
//         rotation: { x: 0, y: 0, z: 0 }
//     });

//     const initData = {
//         type: 'init',
//         socketId,
//         players: Array.from(players.entries()).map(([id, player]) => ({
//             socketId: id,
//             username: player.username,
//             position: player.position,
//             rotation: player.rotation
//         }))
//     };
//     socket.send(JSON.stringify(initData));

//     broadcastPlayerCount();

//     setTimeout(() => {
//         const player = players.get(socketId);
//         if (player) { // Guard against undefined
//             broadcast({
//                 type: 'playerJoined',
//                 socketId,
//                 username: player.username,
//                 position: player.position,
//                 rotation: player.rotation
//             }, socket);
//         } else {
//             console.warn(`Player ${socketId} not found for playerJoined broadcast`);
//         }
//     }, 100);

//     socket.on('message', (message) => {
//         try {
//             const data = JSON.parse(message);
//             console.log(`Received message from ${socketId}:`, data);

//             if (data.type === 'setUsername') {
//                 username = data.username || username;
//                 const player = players.get(socketId);
//                 if (player) {
//                     player.username = username;
//                     console.log(`Username set for ${socketId} to ${username}`);
//                     broadcast({
//                         type: 'playerJoined',
//                         socketId,
//                         username,
//                         position: player.position,
//                         rotation: player.rotation
//                     }, socket);
//                 }
//             } else if (data.type === 'setIslands') {
//                 islands = data.islands || [];
//                 console.log('Islands updated from client:', islands);
//             } else if (data.type === 'chat') {
//                 const player = players.get(socketId);
//                 if (player) {
//                     console.log(`Broadcasting chat message from ${player.username}: ${data.message}`);
//                     broadcast({
//                         type: 'chat',
//                         username: player.username,
//                         message: data.message
//                     });
//                 }
//             } else if (data.type === 'update') {
//                 const player = players.get(socketId);
//                 if (player) {
//                     const newPosition = data.position;
//                     const newRotation = data.rotation;

//                     let canMove = true;
//                     let bounceVector = { x: 0, z: 0 };

//                     for (const [otherId, otherPlayer] of players) {
//                         if (otherId === socketId) continue;

//                         const dx = newPosition.x - otherPlayer.position.x;
//                         const dz = newPosition.z - otherPlayer.position.z;
//                         const distance = Math.sqrt(dx * dx + dz * dz);

//                         if (distance < BOAT_RADIUS * 2) {
//                             canMove = false;
//                             console.log(`Collision detected between ${socketId} and ${otherId}`);
//                             const magnitude = Math.sqrt(dx * dx + dz * dz);
//                             if (magnitude > 0) {
//                                 bounceVector.x = (dx / magnitude) * (BOAT_RADIUS * 2 - distance);
//                                 bounceVector.z = (dz / magnitude) * (BOAT_RADIUS * 2 - distance);
//                             }
//                             break;
//                         }
//                     }

//                     if (canMove) {
//                         for (const island of islands) {
//                             const dx = newPosition.x - island.x;
//                             const dz = newPosition.z - island.z;
//                             const distance = Math.sqrt(dx * dx + dz * dz);
//                             if (distance < BOAT_RADIUS + island.radius) {
//                                 canMove = false;
//                                 console.log(`Collision with island at (${island.x}, ${island.z})`);
//                                 const magnitude = Math.sqrt(dx * dx + dz * dz);
//                                 if (magnitude > 0) {
//                                     bounceVector.x = (dx / magnitude) * (BOAT_RADIUS + island.radius - distance);
//                                     bounceVector.z = (dz / magnitude) * (BOAT_RADIUS + island.radius - distance);
//                                 }
//                                 break;
//                             }
//                         }
//                     }

//                     if (canMove) {
//                         player.position = newPosition;
//                         player.rotation = newRotation;
//                     } else {
//                         player.position.x = player.position.x + bounceVector.x;
//                         player.position.z = player.position.z + bounceVector.z;
//                         newPosition.x = player.position.x;
//                         newPosition.z = player.position.z;
//                     }

//                     broadcast({
//                         type: 'update',
//                         socketId,
//                         position: newPosition,
//                         rotation: newRotation
//                     }, socket);
//                 }
//             }
//         } catch (e) {
//             console.error(`Error processing message from ${socketId}:`, e);
//         }
//     });

//     socket.on('close', () => {
//         console.log(`Player ${socketId} disconnected`);
//         players.delete(socketId);
//         broadcast({
//             type: 'playerLeft',
//             socketId
//         });
//         broadcastPlayerCount();
//     });
// });

// function broadcast(data, excludeSocket = null) {
//     server.clients.forEach((client) => {
//         if (client !== excludeSocket && client.readyState === WebSocket.OPEN) {
//             console.log(`Broadcasting to client:`, JSON.stringify(data));
//             client.send(JSON.stringify(data));
//         }
//     });
// }

// function broadcastPlayerCount() {
//     const countData = {
//         type: 'playerCount',
//         count: players.size
//     };
//     console.log('Broadcasting player count:', JSON.stringify(countData));
//     broadcast(countData);
// }

// console.log('Server running on port', process.env.PORT || 8080);
