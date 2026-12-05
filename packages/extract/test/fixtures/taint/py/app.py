# Taint analysis fixture: each line marked `taint: <kind>` must be reported, each line marked `safe` must not.
import html
import os
import pickle
import shlex
import sqlite3
import subprocess
import sys

import requests
import yaml
from fastapi import APIRouter
from flask import Flask, Markup, redirect, render_template_string, request, send_file
from werkzeug.utils import secure_filename

app = Flask(__name__)
router = APIRouter()
MODES = {"fast", "slow"}


def run_tool(args):
    """A helper of the same file: its parameter reaches the shell."""
    os.system("tool " + args)  # taint: command-injection


def normalise(value):
    return value.strip().lower()


@app.route("/command")
def command():
    run_tool(request.args.get("args"))
    os.system("tool " + shlex.quote(request.args["file"]))  # safe
    subprocess.run(["tool", request.args["file"]])  # safe: no shell
    subprocess.run(f"tool {request.args['flag']}", shell=True)  # taint: command-injection
    mode = request.args["mode"]
    if mode not in MODES:
        return "unknown mode"
    os.popen("tool --mode " + mode)  # safe: allow-list
    return "ok"


@app.route("/code", methods=["POST"])
def code():
    eval(request.json["expression"])  # taint: code-injection
    exec(str(int(request.json["n"])))  # safe
    return "ok"


@app.route("/sql")
def sql():
    cursor = sqlite3.connect("app.db").cursor()
    name = normalise(request.args["name"])
    cursor.execute("SELECT * FROM users WHERE name = '%s'" % name)  # taint: sql-injection
    cursor.execute("SELECT * FROM users WHERE name = ?", (name,))  # safe: parameterised
    cursor.execute(f"SELECT * FROM users WHERE id = {request.args['id']}")  # taint: sql-injection
    cursor.execute("SELECT * FROM users WHERE city = '{}'".format(request.form["city"]))  # taint: sql-injection
    return "ok"


@app.route("/files/<name>")
def files(name):
    open(os.path.join("/srv/files", name))  # taint: path-traversal
    send_file(os.path.join("/srv/files", secure_filename(name)))  # safe
    return "ok"


@app.route("/hello")
def hello():
    Markup(request.args["bio"])  # taint: xss
    render_template_string("<p>" + html.escape(request.args["name"]) + "</p>")  # safe
    return f"<h1>Hello {request.args['name']}</h1>"  # taint: xss


@app.route("/login")
def login():
    redirect("/users/" + request.args["id"])  # safe: fixed path
    return redirect(request.args["next"])  # taint: open-redirect


@app.route("/session", methods=["POST"])
def session():
    pickle.loads(request.data)  # taint: deserialization
    yaml.load(request.data, Loader=yaml.SafeLoader)  # safe
    yaml.load(request.data)  # taint: deserialization
    return "ok"


@app.route("/proxy")
def proxy():
    requests.get(request.args["url"])  # taint: ssrf
    requests.get("https://api.example.com/items/" + request.args["id"])  # safe: fixed host
    return {"ok": True}


@router.get("/items/{item_id}")
def item(item_id: int, q: str):
    os.system("tool " + q)  # taint: command-injection
    os.system("tool " + str(item_id))  # safe


def django_view(request):
    cursor = sqlite3.connect("app.db").cursor()
    cursor.execute("SELECT * FROM users WHERE id = %s" % request.GET["id"])  # taint: sql-injection
    return cursor.fetchall()


if __name__ == "__main__":
    os.system("tool " + sys.argv[1])  # taint: command-injection
