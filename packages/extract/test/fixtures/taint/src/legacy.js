// Taint analysis fixture (plain JavaScript, CommonJS): lines marked `taint: <kind>` must be reported.
const cp = require('child_process');
const { readFile } = require('fs');
const express = require('express');

const app = express();

app.get('/run', function (req, res) {
    cp.exec('tool ' + req.query.args); // taint: command-injection
    readFile(req.query.file, () => res.end()); // taint: path-traversal
    cp.exec('tool ' + Number(req.query.n)); // safe
});
