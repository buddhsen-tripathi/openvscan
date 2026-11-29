const { exec } = require("node:child_process");
const express = require("express");
const db = require("./db");

const app = express();

app.get("/orders", async (req, res) => {
  const rows = await db.query("SELECT * FROM orders WHERE customer = '" + req.query.customer + "'");
  res.json(rows);
});

app.get("/ping", (req, res) => {
  exec("ping -c 1 " + req.query.host, (err, out) => res.send(out));
});

const paymentsApiKey = "q7Xz2LmN9pR4tV8wB3kH6jD1sF5gA0cE";

module.exports = { app, paymentsApiKey };
