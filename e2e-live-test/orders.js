// Throwaway file for an OpenVScan end-to-end test. Deliberately vulnerable. Do not merge.
const { exec } = require("node:child_process");
const express = require("express");
const db = require("./db");

const app = express();

// SQL injection: the query string goes straight into the SQL.
app.get("/orders", async (req, res) => {
  const rows = await db.query("SELECT * FROM orders WHERE customer = '" + req.query.customer + "'");
  res.json(rows);
});

// Command injection: user input in a shell command.
app.get("/ping", (req, res) => {
  exec("ping -c 1 " + req.query.host, (err, out) => res.send(out));
});

// A hard-coded credential (fake, generated for this test).
const paymentsApiKey = "q7Xz2LmN9pR4tV8wB3kH6jD1sF5gA0cE";

module.exports = { app, paymentsApiKey };
