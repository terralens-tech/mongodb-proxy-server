import express from "express";
import cors from "cors";
import { MongoClient } from "mongodb";

const app = express();

app.use(cors());
app.use(express.json({ limit: "100mb" }));
app.use(express.urlencoded({ limit: "100mb", extended: true }));

const MONGO_URI = process.env.MONGO_URI;
const DB_NAME = process.env.DB_NAME || "pts_app";
const API_SECRET = process.env.API_SECRET || "";
const PORT = process.env.PORT || 3000;

/* ─── MongoDB Connection with Auto-Reconnect ─── */
let cachedClient = null;
let isConnecting = false;

async function getDb() {
  if (cachedClient) {
    try {
      // Lightweight ping to verify connection is alive
      await cachedClient.db("admin").command({ ping: 1 });
      return cachedClient.db(DB_NAME);
    } catch {
      console.warn("MongoDB connection lost, reconnecting...");
      cachedClient = null;
    }
  }

  if (isConnecting) {
    // Wait for in-flight connection attempt
    await new Promise((r) => setTimeout(r, 500));
    if (cachedClient) return cachedClient.db(DB_NAME);
  }

  isConnecting = true;
  try {
    cachedClient = new MongoClient(MONGO_URI, {
      maxPoolSize: 20,
      minPoolSize: 2,
      connectTimeoutMS: 10000,
      socketTimeoutMS: 45000,
      serverSelectionTimeoutMS: 15000,
      retryWrites: true,
      retryReads: true,
    });
    await cachedClient.connect();
    console.log("Connected to MongoDB Atlas");
    await ensureIndexes(cachedClient.db(DB_NAME));
  } finally {
    isConnecting = false;
  }
  return cachedClient.db(DB_NAME);
}

/* ─── Auto-create Indexes on Startup ─── */
let indexesCreated = false;

async function ensureIndexes(db) {
  if (indexesCreated) return;
  try {
    const cols = {
      properties: [
        { key: { project_id: 1, gis_id: 1 }, options: { unique: true } },
        { key: { project_id: 1 } },
        { key: { survey_status: 1 } },
        { key: { created_at: -1 } },
      ],
      projects: [
        { key: { id: 1 }, options: { unique: true } },
        { key: { created_at: -1 } },
      ],
      assignments: [
        { key: { project_id: 1, property_gis_id: 1 } },
        { key: { surveyor_id: 1 } },
        { key: { project_id: 1 } },
      ],
      profiles: [
        { key: { user_id: 1 }, options: { unique: true } },
        { key: { email: 1 } },
      ],
      credentials: [{ key: { user_id: 1 }, options: { unique: true } }, { key: { email: 1 } }],
      roles: [{ key: { user_id: 1 } }],
      audit_log: [{ key: { created_at: -1 } }],
      assessments: [
        { key: { project_id: 1, gis_id: 1 } },
        { key: { project_id: 1 } },
        { key: { created_at: -1 } },
      ],
      notifications: [
        { key: { user_id: 1, read: 1 } },
        { key: { created_at: -1 } },
      ],
    };

    for (const [colName, indexes] of Object.entries(cols)) {
      const col = db.collection(colName);
      for (const idx of indexes) {
        try {
          await col.createIndex(idx.key, { background: true, ...idx.options });
        } catch {
          // Index may already exist with different options – safe to skip
        }
      }
    }
    indexesCreated = true;
    console.log("Indexes verified/created");
  } catch (e) {
    console.warn("Index creation warning (non-fatal):", e.message);
  }
}

/* ─── Authentication Middleware ─── */
function authMiddleware(req, res, next) {
  if (API_SECRET && req.headers["x-api-secret"] !== API_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

/* ─── Default projection (excludes heavy fields unless client overrides) ─── */
const HEAVY_FIELD_EXCLUSION = { geojson_data: 0, geometry: 0 };

/* ─── Main Proxy Endpoint ─── */
app.post("/api/mongo", authMiddleware, async (req, res) => {
  try {
    const {
      action,
      collection,
      filter,
      data,
      sort,
      limit: queryLimit,
      skip,
      projection,
      pipeline,
      update,
    } = req.body;

    if (!collection) {
      return res.status(400).json({ error: "Collection name required" });
    }

    const db = await getDb();
    const col = db.collection(collection);

    let result;

    switch (action) {
      /* ── FIND ── */
      case "find": {
        // If client sends a projection, use it; otherwise exclude heavy fields
        const finalProjection = projection || HEAVY_FIELD_EXCLUSION;

        let finalLimit = queryLimit || 100;
        if (finalLimit > 5000) finalLimit = 5000;

        let cursor = col.find(filter || {}, { projection: finalProjection });

        if (sort) {
          cursor = cursor.sort(sort).allowDiskUse(true);
        }
        if (skip && skip > 0) {
          cursor = cursor.skip(skip);
        }

        cursor = cursor.limit(finalLimit);
        result = await cursor.toArray();
        break;
      }

      /* ── FIND ONE ── */
      case "findOne": {
        // If client sends a projection (even empty {}), honour it; otherwise exclude heavy fields
        const finalProjection =
          projection !== undefined && projection !== null
            ? Object.keys(projection).length > 0
              ? projection
              : undefined // empty {} = return everything
            : HEAVY_FIELD_EXCLUSION;

        const opts = finalProjection ? { projection: finalProjection } : {};
        result = await col.findOne(filter || {}, opts);
        break;
      }

      /* ── COUNT ── */
      case "countDocuments": {
        const count = await col.countDocuments(filter || {});
        result = { count };
        break;
      }

      /* ── AGGREGATE ── */
      case "aggregate": {
        if (!Array.isArray(pipeline)) {
          return res.status(400).json({ error: "Pipeline must be an array" });
        }
        result = await col.aggregate(pipeline, { allowDiskUse: true }).toArray();
        break;
      }

      /* ── INSERT ── */
      case "insertOne": {
        const r = await col.insertOne(data);
        result = { insertedId: r.insertedId };
        break;
      }

      case "insertMany": {
        const r = await col.insertMany(data, { ordered: false });
        result = { insertedCount: r.insertedCount };
        break;
      }

      /* ── UPDATE ── */
      case "updateOne": {
        // Support both simple $set via 'data' and raw update operators via 'update'
        const updateDoc = update || { $set: data };
        const r = await col.updateOne(filter, updateDoc);
        result = {
          matchedCount: r.matchedCount,
          modifiedCount: r.modifiedCount,
        };
        break;
      }

      case "updateMany": {
        const updateDoc = update || { $set: data };
        const r = await col.updateMany(filter, updateDoc);
        result = {
          matchedCount: r.matchedCount,
          modifiedCount: r.modifiedCount,
        };
        break;
      }

      case "upsertOne": {
        const updateDoc = update || { $set: data };
        const r = await col.updateOne(filter, updateDoc, { upsert: true });
        result = {
          matchedCount: r.matchedCount,
          modifiedCount: r.modifiedCount,
          upsertedId: r.upsertedId,
        };
        break;
      }

      /* ── DELETE ── */
      case "deleteOne": {
        const r = await col.deleteOne(filter);
        result = { deletedCount: r.deletedCount };
        break;
      }

      case "deleteMany": {
        const r = await col.deleteMany(filter);
        result = { deletedCount: r.deletedCount };
        break;
      }

      /* ── DISTINCT ── */
      case "distinct": {
        const field = req.body.field;
        if (!field) return res.status(400).json({ error: "Field name required for distinct" });
        result = await col.distinct(field, filter || {});
        break;
      }

      default:
        return res.status(400).json({ error: `Unknown action: ${action}` });
    }

    const json = JSON.stringify(result);
    res.set("Content-Type", "application/json");
    res.send(json);
  } catch (error) {
    console.error("MongoDB proxy error:", error);
    res.status(500).json({ error: error.message });
  }
});

/* ─── Health Endpoint ─── */
app.get("/health", async (_, res) => {
  try {
    const db = await getDb();
    await db.command({ ping: 1 });
    res.json({ status: "ok", db: "connected" });
  } catch (e) {
    res.status(503).json({ status: "error", db: "disconnected", message: e.message });
  }
});

/* ─── Graceful Shutdown ─── */
async function shutdown() {
  console.log("Shutting down...");
  if (cachedClient) {
    await cachedClient.close();
    console.log("MongoDB connection closed");
  }
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

app.listen(PORT, () => {
  console.log(`MongoDB proxy running on port ${PORT}`);
});
