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

let cachedClient = null;

async function getDb() {
  if (!cachedClient) {
    cachedClient = new MongoClient(MONGO_URI);
    await cachedClient.connect();
    console.log("Connected to MongoDB Atlas");
  }
  return cachedClient.db(DB_NAME);
}

// Simple auth middleware
function authMiddleware(req, res, next) {
  if (API_SECRET && req.headers["x-api-secret"] !== API_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

app.post("/api/mongo", authMiddleware, async (req, res) => {
  try {
    const { action, collection, filter, data, sort, limit: queryLimit, projection } = req.body;
    const db = await getDb();
    const col = db.collection(collection);
    let result;

    switch (action) {
      case "find": {
        let cursor = col.find(filter || {}, projection ? { projection } : {}).allowDiskUse();
        if (sort) cursor = cursor.sort(sort);
        if (queryLimit) cursor = cursor.limit(queryLimit);
        result = await cursor.toArray();
        break;
      }
      case "findOne":
        result = await col.findOne(filter || {});
        break;
      case "insertOne": {
        const r = await col.insertOne(data);
        result = { insertedId: r.insertedId };
        break;
      }
      case "insertMany": {
        const r = await col.insertMany(data);
        result = { insertedCount: r.insertedCount };
        break;
      }
      case "updateOne": {
        const r = await col.updateOne(filter, { $set: data });
        result = { matchedCount: r.matchedCount, modifiedCount: r.modifiedCount };
        break;
      }
      case "updateMany": {
        const r = await col.updateMany(filter, { $set: data });
        result = { matchedCount: r.matchedCount, modifiedCount: r.modifiedCount };
        break;
      }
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
      case "upsertOne": {
        const r = await col.updateOne(filter, { $set: data }, { upsert: true });
        result = { matchedCount: r.matchedCount, modifiedCount: r.modifiedCount, upsertedId: r.upsertedId };
        break;
      }
      default:
        return res.status(400).json({ error: `Unknown action: ${action}` });
    }

    const json = JSON.stringify(result);
    res.set('Content-Type', 'application/json');
    res.send(json);
  } catch (error) {
    console.error("MongoDB proxy error:", error);
    res.status(500).json({ error: error.message });
  }
});

app.get("/health", (_, res) => res.json({ status: "ok" }));

app.listen(PORT, () => console.log(`MongoDB proxy running on port ${PORT}`));
