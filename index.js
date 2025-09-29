const express = require('express');
const { Pool } = require('pg');
const axios = require('axios');
const cors = require('cors');

// --- CRITICAL: VERCEL ENVIRONMENT VARIABLES ---
// These values are retrieved from Vercel's environment settings.
const NEON_URI = process.env.NEON_URI;
const TS_CHANNEL_ID = process.env.TS_CHANNEL_ID;
const TS_READ_API_KEY = process.env.TS_READ_API_KEY;
const TS_WRITE_API_KEY = process.env.TS_WRITE_API_KEY;

// ThingSpeak Field Mapping (Must match ESP8266 code)
const FIELD_OUTPUT_KWH = 1;      // ESP -> TS (Total KWh)
const FIELD_OUTPUT_WATTS = 2;    // ESP -> TS (Live Power)
const FIELD_INPUT_TIER1_PRICE = 3; // TS -> ESP (Rupee Price for OLED display)
const FIELD_INPUT_RESET_FLAG = 4; // TS -> ESP (Command: Reset total KWh)

// --- DATABASE CONNECTION ---
// The Pool is used for persistent connection management in a serverless context.
const pool = new Pool({
    connectionString: NEON_URI,
    ssl: {
        rejectUnauthorized: false
    }
});

// Test the database connection immediately on startup
pool.connect()
    .then(client => {
        console.log("Database connection successful.");
        client.release();
    })
    .catch(err => {
        console.error("CRITICAL: Database connection FAILED. Check NEON_URI environment variable.");
        console.error("Error details:", err);
    });

// Initialize Express App
const app = express();

// Middleware
app.use(cors());
app.use(express.json());

// --- DATABASE FUNCTIONS ---

// Function to fetch the latest billing configuration from PostgreSQL
async function getLatestBillingConfig() {
    const client = await pool.connect();
    try {
        const query = `
            SELECT 
                unit_price_tier1, unit_price_tier2, fixed_charge_rs, 
                freewheeling_charge_percent, start_kwh_reading
            FROM billing_config
            ORDER BY effective_date DESC
            LIMIT 1;
        `;
        const result = await client.query(query);
        if (result.rows.length === 0) {
            // Return default config if table is empty
            return {
                unitPriceTier1: 4.17,
                unitPriceTier2: 7.00,
                fixedChargeRs: 50.00,
                freewheelingChargePercent: 5.00,
                startKwhReading: 0.000
            };
        }
        return {
            unitPriceTier1: parseFloat(result.rows[0].unit_price_tier1),
            unitPriceTier2: parseFloat(result.rows[0].unit_price_tier2),
            fixedChargeRs: parseFloat(result.rows[0].fixed_charge_rs),
            freewheelingChargePercent: parseFloat(result.rows[0].freewheeling_charge_percent),
            startKwhReading: parseFloat(result.rows[0].start_kwh_reading)
        };
    } finally {
        client.release();
    }
}

// Function to insert a new billing configuration into PostgreSQL
async function insertBillingConfig(config) {
    const client = await pool.connect();
    try {
        const query = `
            INSERT INTO billing_config (
                unit_price_tier1, unit_price_tier2, fixed_charge_rs, 
                freewheeling_charge_percent, start_kwh_reading
            ) VALUES ($1, $2, $3, $4, $5);
        `;
        const values = [
            config.unitPriceTier1,
            config.unitPriceTier2,
            config.fixedChargeRs,
            config.freewheelingChargePercent,
            config.startKwhReading
        ];
        await client.query(query, values);
        return true;
    } catch (error) {
        console.error("Database Error: Failed to insert new configuration:", error);
        return false;
    } finally {
        client.release();
    }
}

// --- THINGSPEAK FUNCTIONS ---

// Function to fetch the latest KWh and Watt readings from ThingSpeak
async function fetchLatestThingSpeakData() {
    const readUrl = `https://api.thingspeak.com/channels/${TS_CHANNEL_ID}/feeds/last.json?api_key=${TS_READ_API_KEY}&results=1`;
    try {
        const response = await axios.get(readUrl);
        const data = response.data;
        if (!data || !data.field_1) {
            console.warn("ThingSpeak read warning: Data fields not found. Using defaults.");
            return { totalKwh: 0.000, webpow: 0.00 };
        }
        return {
            // Field 1 is total KWh
            totalKwh: parseFloat(data[`field_${FIELD_OUTPUT_KWH}`] || 0.000),
            // Field 2 is live power (Watts)
            webpow: parseFloat(data[`field_${FIELD_OUTPUT_WATTS}`] || 0.00),
        };
    } catch (error) {
        console.error("ThingSpeak Read Error:", error.message);
        return { totalKwh: 0.000, webpow: 0.00 };
    }
}

// Function to sync Tier 1 Rupee Price to ThingSpeak Field 3 (for ESP OLED)
async function syncThingSpeakRupee(unitPrice) {
    // Multiply by 100 to maintain precision as ThingSpeak often handles fields as integers
    const priceValue = Math.round(unitPrice * 100); 
    const writeUrl = `https://api.thingspeak.com/update?api_key=${TS_WRITE_API_KEY}&field${FIELD_INPUT_TIER1_PRICE}=${priceValue}`;

    try {
        const response = await axios.get(writeUrl);
        if (response.data > 0) {
            console.log(`Tier 1 Rupee synced successfully. Entry ID: ${response.data}`);
            return true;
        } else {
            console.error(`ThingSpeak write failed. Entry ID: ${response.data}. Response data: ${response.data}`);
            return false;
        }
    } catch (error) {
        console.error("ThingSpeak Sync Error:", error.message);
        return false;
    }
}

// Function to set the Reset Command Flag (Field 4)
async function sendResetCommand() {
    // Send command to ThingSpeak Field 4 = 1
    const writeUrl = `https://api.thingspeak.com/update?api_key=${TS_WRITE_API_KEY}&field${FIELD_INPUT_RESET_FLAG}=1`;

    try {
        const response = await axios.get(writeUrl);
        if (response.data > 0) {
            console.log(`Command set successfully. Entry ID: ${response.data}. ESP will now reset.`);
            return true;
        } else {
            console.error(`ThingSpeak write failed for Field ${FIELD_INPUT_RESET_FLAG}. Entry ID: ${response.data}. Response data: ${response.data}`);
            return false;
        }
    } catch (error) {
        console.error("Remote Reset Error:", error.message);
        return false;
    }
}

// --- BILLING LOGIC ---

function calculateEstimatedBill(kwhConsumption, config) {
    const consumption = parseFloat(kwhConsumption);
    const tier1 = parseFloat(config.unitPriceTier1);
    const tier2 = parseFloat(config.unitPriceTier2);
    const fixed = parseFloat(config.fixedChargeRs);
    const freewheel = parseFloat(config.freewheelingChargePercent) / 100;

    let totalEnergyCost = 0;
    const tier1Limit = 100;

    if (consumption <= 0) {
        totalEnergyCost = 0;
    } else if (consumption <= tier1Limit) {
        // Only Tier 1 applies
        totalEnergyCost = consumption * tier1;
    } else {
        // Tier 1 fully applies to 100 kWh, Tier 2 applies to the rest
        const tier1Cost = tier1Limit * tier1;
        const tier2Consumption = consumption - tier1Limit;
        const tier2Cost = tier2Consumption * tier2;
        totalEnergyCost = tier1Cost + tier2Cost;
    }

    // Apply freewheeling charge to the energy cost
    const totalCostBeforeFixed = totalEnergyCost * (1 + freewheel);

    // Add fixed charge
    const finalBill = totalCostBeforeFixed + fixed;

    return finalBill.toFixed(2);
}

// --- API ENDPOINTS ---

// Endpoint for fetching status and configuration
app.get('/api/status', async (req, res) => {
    try {
        // 1. Fetch current readings from ThingSpeak
        const thingSpeakData = await fetchLatestThingSpeakData();
        const currentKwhReading = thingSpeakData.totalKwh;
        const webpow = thingSpeakData.webpow;

        // 2. Fetch latest configuration from PostgreSQL
        const config = await getLatestBillingConfig();

        // 3. Calculate Consumption (Additive Logic)
        const startKwhReading = config.startKwhReading;
        
        // As per user request: Total Billed KWh = Raw Reading + Starting Offset
        const kwhConsumption = (currentKwhReading + startKwhReading).toFixed(3); 
        
        // 4. Calculate Bill
        const billAmount = calculateEstimatedBill(kwhConsumption, config);

        res.json({
            success: true,
            message: 'Status and config fetched successfully.',
            live: {
                currentKwhReading: currentKwhReading.toFixed(3),
                webpow: webpow.toFixed(2),
                kwhConsumption: kwhConsumption, // Adjusted for billing
                billAmount: billAmount
            },
            config: config
        });

    } catch (error) {
        console.error("API Status Error:", error);
        res.status(500).json({ success: false, message: 'Failed to retrieve data or calculate status.' });
    }
});

// Endpoint for updating billing configuration
app.post('/api/config', async (req, res) => {
    const configData = req.body;

    // Convert string inputs to floats
    const config = {
        unitPriceTier1: parseFloat(configData.unitPriceTier1),
        unitPriceTier2: parseFloat(configData.unitPriceTier2),
        fixedChargeRs: parseFloat(configData.fixedChargeRs),
        freewheelingChargePercent: parseFloat(configData.freewheelingChargePercent),
        startKwhReading: parseFloat(configData.startKwhReading)
    };

    // 1. Save all configuration to PostgreSQL (Persistence)
    const dbSuccess = await insertBillingConfig(config);

    if (!dbSuccess) {
        return res.status(500).json({ success: false, message: 'Failed to save configuration to database. Check Neon credentials/table.' });
    }

    // 2. Sync Tier 1 Rupee Price to ThingSpeak Field 3 (OLED display sync)
    // This is done independently of the DB save.
    const syncSuccess = await syncThingSpeakRupee(config.unitPriceTier1);

    if (!syncSuccess) {
         // Log warning but proceed as DB save was successful
         console.warn("WARNING: DB save successful, but ThingSpeak Tier 1 Rupee sync FAILED.");
    }
    
    res.json({ 
        success: true, 
        message: 'Configuration updated successfully in DB. Tier 1 Rupee synced to ESP via ThingSpeak Field 3.' 
    });
});

// Endpoint for initiating remote reset command (Field 4)
app.post('/api/reset', async (req, res) => {
    
    // 1. Send command (Field 4 = 1)
    const commandSuccess = await sendResetCommand();

    if (!commandSuccess) {
        return res.status(500).json({ success: false, message: 'Failed to send RESET command flag to ThingSpeak Field 4.' });
    }

    // The ESP is now responsible for executing the reset and clearing the flag (Field 4 = 0).
    res.json({ 
        success: true, 
        message: 'Reset command sent (ThingSpeak Field 4 = 1). Device will reset total kWh and clear the flag shortly.' 
    });
});

// Export the app instance for Vercel
module.exports = app;