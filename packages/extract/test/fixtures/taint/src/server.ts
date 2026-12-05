// Taint analysis fixture: each line marked `taint: <kind>` must be reported, each line marked `safe` must not.
import { exec, execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import express from 'express';
import axios from 'axios';
import serialize from 'node-serialize';
import { Pool } from 'pg';

const app = express();
const db = new Pool();
const MODES = ['fast', 'slow'];

/** A helper of the same file: its parameter reaches the shell. */
function runTool(args: string) {
    exec(`tool ${args}`); // taint: command-injection
}

function normalise(value: string) {
    return value.trim().toLowerCase();
}

function escapeHtml(text: string) {
    return text.replace(/</g, '&lt;');
}

app.get('/command', (req, res) => {
    const args = req.query.args as string;
    runTool(args);
    exec('tool ' + parseInt(req.query.n as string, 10)); // safe
    execFile('tool', [req.query.file as string]); // safe: no shell
    spawn('tool', [req.body.flag], { shell: true }); // taint: command-injection
    const mode = req.query.mode as string;
    if (!MODES.includes(mode)) return res.status(400).end();
    exec(`tool --mode ${mode}`); // safe: allow-list
});

app.post('/code', (req, res) => {
    eval(req.body.expression); // taint: code-injection
    new Function('x', req.body.source); // taint: code-injection
    vm.runInNewContext(String(Number(req.body.n))); // safe
    res.json({ ok: true });
});

app.get('/sql', async (req, res) => {
    const { id } = req.params;
    await db.query(`SELECT * FROM users WHERE id = ${id}`); // taint: sql-injection
    await db.query('SELECT * FROM users WHERE id = $1', [id]); // safe: parameterised
    const name = normalise(req.query.name as string);
    await db.query("SELECT * FROM users WHERE name = '" + name + "'"); // taint: sql-injection
    res.end();
});

app.get('/files', (req, res) => {
    const file = path.join('/srv/files', req.query.file as string);
    fs.readFileSync(file); // taint: path-traversal
    fs.readFileSync(path.join('/srv/files', path.basename(req.query.file as string))); // safe
    res.sendFile(req.params.name); // taint: path-traversal
    res.sendFile(req.params.name, { root: '/srv/files' }); // safe: root
});

app.get('/hello', (req, res) => {
    const card = { innerHTML: '' };
    card.innerHTML = req.query.bio as string; // taint: xss
    res.send(`<h1>Hello ${escapeHtml(req.query.name as string)}</h1>`); // safe
    res.send(`<h1>Hello ${req.query.name}</h1>`); // taint: xss
});

app.get('/login', (req, res) => {
    res.redirect(`/users/${req.query.id}`); // safe: fixed path
    res.redirect(req.query.next as string); // taint: open-redirect
});

app.post('/session', (req, res) => {
    serialize.unserialize(req.cookies.session); // taint: deserialization
    serialize.unserialize(JSON.stringify({ n: Number(req.cookies.n) })); // safe
    res.end();
});

app.get('/proxy', async (req, res) => {
    await axios.get(req.query.url as string); // taint: ssrf
    await fetch('https://api.example.com/items/' + encodeURIComponent(req.query.id as string)); // safe
    await fetch(`https://api.example.com/items/${req.query.id}`); // safe: fixed host
    res.end();
});

// The command line counts only with "taint": { "localSources": true }.
export function runFromCommandLine(): void {
    exec('tool ' + process.argv[2]); // taint: command-injection
}
