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

/* ------------------------------
   MongoDB Connection
------------------------------ */

async function getDb() {

  if (!cachedClient) {

    cachedClient = new MongoClient(MONGO_URI, {
      maxPoolSize: 20,
      connectTimeoutMS: 10000,
      socketTimeoutMS: 45000
    });

    await cachedClient.connect();

    console.log("Connected to MongoDB Atlas");
  }

  return cachedClient.db(DB_NAME);
}

/* ------------------------------
   Authentication Middleware
------------------------------ */

function authMiddleware(req, res, next) {

  if (API_SECRET && req.headers["x-api-secret"] !== API_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  next();
}

/* ------------------------------
   MongoDB Proxy Endpoint
------------------------------ */

app.post("/api/mongo", authMiddleware, async (req, res) => {

  try {

    const {
      action,
      collection,
      filter,
      data,
      sort,
      limit: queryLimit,
      projection
    } = req.body;

    if (!collection) {
      return res.status(400).json({ error: "Collection name required" });
    }

    const db = await getDb();
    const col = db.collection(collection);

    let result;

    switch (action) {

      /* ------------------------------
         FIND (Most common operation)
      ------------------------------ */

      case "find": {

        /* Default projection removes heavy GIS fields */

        const defaultProjection = {
          geojson_data: 0,
          geometry: 0
        };

        const finalProjection = projection || defaultProjection;

        /* Prevent unlimited query sizes */

        let finalLimit = queryLimit || 100;

        if (finalLimit > 1000) {
          finalLimit = 1000;
        }

        let cursor = col
          .find(filter || {}, { projection: finalProjection })
          .allowDiskUse();

        if (sort) {
          cursor = cursor.sort(sort);
        }

        cursor = cursor.limit(finalLimit);

        result = await cursor.toArray();

        break;
      }

      /* ------------------------------
         FIND ONE
      ------------------------------ */

      case "findOne": {

        const defaultProjection = {
          geojson_data: 0,
          geometry: 0
        };

        result = await col.findOne(filter || {}, { projection: defaultProjection });

        break;
      }

      /* ------------------------------
         INSERT ONE
      ------------------------------ */

      case "insertOne": {

        const r = await col.insertOne(data);

        result = {
          insertedId: r.insertedId
        };

        break;
      }

      /* ------------------------------
         INSERT MANY
      ------------------------------ */

      case "insertMany": {

        const r = await col.insertMany(data);

        result = {
          insertedCount: r.insertedCount
        };

        break;
      }

      /* ------------------------------
         UPDATE ONE
      ------------------------------ */

      case "updateOne": {

        const r = await col.updateOne(filter, { $set: data });

        result = {
          matchedCount: r.matchedCount,
          modifiedCount: r.modifiedCount
        };

        break;
      }

      /* ------------------------------
         UPDATE MANY
      ------------------------------ */

      case "updateMany": {

        const r = await col.updateMany(filter, { $set: data });

        result = {
          matchedCount: r.matchedCount,
          modifiedCount: r.modifiedCount
        };

        break;
      }

      /* ------------------------------
         UPSERT ONE
      ------------------------------ */

      case "upsertOne": {

        const r = await col.updateOne(
          filter,
          { $set: data },
          { upsert: true }
        );

        result = {
          matchedCount: r.matchedCount,
          modifiedCount: r.modifiedCount,
          upsertedId: r.upsertedId
        };

        break;
      }

      /* ------------------------------
         DELETE ONE
      ------------------------------ */

      case "deleteOne": {

        const r = await col.deleteOne(filter);

        result = {
          deletedCount: r.deletedCount
        };

        break;
      }

      /* ------------------------------
         DELETE MANY
      ------------------------------ */

      case "deleteMany": {

        const r = await col.deleteMany(filter);

        result = {
          deletedCount: r.deletedCount
        };

        break;
      }

      default:

        return res.status(400).json({
          error: `Unknown action: ${action}`
        });

    }

    const json = JSON.stringify(result);

    res.set("Content-Type", "application/json");

    res.send(json);

  } catch (error) {

    console.error("MongoDB proxy error:", error);

    res.status(500).json({
      error: error.message
    });

  }

});

/* ------------------------------
   Health Check Endpoint
------------------------------ */

app.get("/health", (_, res) => {

  res.json({
    status: "ok"
  });

});

/* ------------------------------
   Start Server
------------------------------ */

app.listen(PORT, () => {

  console.log(`MongoDB proxy running on port ${PORT}`);

});