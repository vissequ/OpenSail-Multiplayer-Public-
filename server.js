const WebSocket = require('ws');
const express = require('express');
const path = require('path');
const { Pool } = require('pg'); // Added for PostgreSQL

const app = express();
const httpServer = app.listen(process.env.PORT || 8080); // Use Railway's PORT or default to 8080 locally
const server = new WebSocket.Server({ server: httpServer }); // Attach WebSocket to HTTP server

const players = new Map();
const BOAT_RADIUS = 40;

// Define island positions and radii (mirrored from index.html)
const islands = [
    { x: 1250, z: -750, radius: 150 * 15 },   // Island 4
    { x: 15000, z: 15000, radius: 150 * 19 },  // Island 5
    { x: -5000, z: -5000, radius: 150 * 19.5 } // Island 6
];

// Database connection using Railway's DATABASE_URL
const pool = new Pool({
    connectionString: process.env.DATABASE_URL
});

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

        // Add username and password columns if they don’t exist
        await pool.query(`
            ALTER TABLE players 
            ADD COLUMN IF NOT EXISTS username VARCHAR(255) UNIQUE NOT NULL DEFAULT 'temp_' || id::text,
            ADD COLUMN IF NOT EXISTS password VARCHAR(255) NOT NULL DEFAULT 'temp';
        `);
        console.log('Username and password columns added or already exist');

        const result = await pool.query('SELECT * FROM players LIMIT 1');
        console.log('Players table contents:', result.rows);
    } catch (err) {
        console.error('Error updating players table:', err.stack);
    }
})();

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
//             INSERT INTO players (email) 
//             VALUES ('test@example.com') 
//             ON CONFLICT (email) DO NOTHING;
//         `);
//         console.log('Test player inserted');
//         const result = await pool.query('SELECT * FROM players LIMIT 1');
//         console.log('Players table contents:', result.rows);
//     } catch (err) {
//         console.error('Error creating players table:', err.stack);
//     }
// })();

// Create players table if it doesn’t exist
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
//         const result = await pool.query('SELECT * FROM players LIMIT 1');
//         console.log('Players table contents:', result.rows);
//     } catch (err) {
//         console.error('Error creating players table:', err);
//     }
// })();

// Serve static files from the 'public' directory
app.use(express.static(path.join(__dirname, 'public')));

// Function to generate a random spawn position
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
    return { x: -8000, y: 10, z: -8000 }; // Fallback far from islands
}

server.on('connection', (socket) => {
    const socketId = Date.now().toString() + Math.random().toString(36).substr(2, 9);
    console.log(`Player ${socketId} connected`);

    // Assign a random spawn position
    const spawnPosition = getRandomSpawnPosition();

    players.set(socketId, {
        socket: socket,
        username: `Player_${socketId.substr(-4)}`,
        position: spawnPosition,
        rotation: { x: 0, y: 0, z: 0 }
    });

    const initData = {
        type: 'init',
        socketId: socketId,
        players: Array.from(players.entries()).map(([id, player]) => ({
            socketId: id,
            username: player.username,
            position: player.position,
            rotation: player.rotation
        }))
    };
    console.log(`Sending init to ${socketId}:`, JSON.stringify(initData));
    socket.send(JSON.stringify(initData));

    broadcastPlayerCount();

    // Slight delay to ensure players map is updated before broadcasting
    setTimeout(() => {
        broadcast({
            type: 'playerJoined',
            socketId: socketId,
            username: players.get(socketId).username,
            position: players.get(socketId).position,
            rotation: players.get(socketId).rotation
        }, socket);
    }, 100); // 100ms delay

    socket.on('message', (message) => {
        try {
            const data = JSON.parse(message);
            console.log(`Received message from ${socketId}:`, data);

            if (data.type === 'chat') {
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

                // Add island collision check on server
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
                    socketId: socketId,
                    position: newPosition,
                    rotation: newRotation
                }, socket);
            } else if (data.type === 'setUsername') {
                const oldUsername = players.get(socketId).username;
                players.get(socketId).username = data.username || oldUsername;
                console.log(`Player ${socketId} changed username from ${oldUsername} to ${data.username}`);
                broadcast({
                    type: 'updateUsername',
                    socketId: socketId,
                    username: players.get(socketId).username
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
            socketId: socketId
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
