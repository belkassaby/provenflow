# Model-checking a code base: `pflow extract`

ProvenFlow's diagrams are models someone draws. `pflow extract` builds them from existing code
instead: the state machines hidden in its fields, the lifecycles of the resources it holds, the
contracts of the design patterns it uses, and the dependencies between its layers. nuXmv then
checks every model. A problem is reported with:
- the code path that shows it (the counterexample, written as the calls that lead there, with
  file and line);
- a concrete fix;
- when an LLM is enabled, a patch that the tool re-checks before calling it verified.

It reads TypeScript/JavaScript (with Angular templates), Python, Java, Kotlin, Groovy, Scala, C,
C++, C#, Go, Rust, Swift, Ruby, PHP and R.

It also checks what AI-generated code most often gets wrong while still compiling and passing its
tests:
- duplicated code, including a function that re-implements one the project already has;
- complexity (Cognitive Complexity and nesting, with each language's limits);
- naming that drifts from the project's conventions;
- imports of packages that the manifest governing the file does not declare and that are not installed (hallucinated dependencies);
- changed lines no test runs, or that no test checks (mutation testing).

On a pull request it reports only what the change adds: against the base revision's analysis, and
against a baseline of accepted findings. Coding agents can run the same checks before they push,
through an MCP server or Claude Code hooks.

The use it was built for is **checking code written by AI assistants**. That code compiles and
passes its tests, yet it can still:
- forget a state in a switch;
- write a status after an `await` without re-checking it;
- start a timer twice;
- construct a singleton with `new`;
- import the UI from the core.

Linters see single lines, and tests see the paths someone thought of. A model checker explores
every order in which the methods can be called.
How this compares with static analysers, software model checkers, specification mining and LLM
code review is in [the state of the art, section 2.8](state-of-the-art.md#28-checking-a-code-base-static-analysis-software-model-checking-specification-mining-llm-review).

- [Quick start](#quick-start)
- [Run it on ProvenFlow yourself](#run-it-on-provenflow-yourself)
- [Languages](#languages)
- [What is extracted and checked](#what-is-extracted-and-checked)
- [Code quality: duplication, complexity, naming, dependencies, tests](#code-quality-duplication-complexity-naming-dependencies-tests)
- [How it works](#how-it-works)
- [What the results mean (soundness)](#what-the-results-mean-soundness)
- [provenflow.config.json](#provenflowconfigjson)
- [Code changes: quick fixes, review, apply](#code-changes-quick-fixes-review-apply)
- [LLM assistance, verified](#llm-assistance-verified)
- [Outputs and CI](#outputs-and-ci)
- [Gating what is new: baseline and new-only](#gating-what-is-new-baseline-and-new-only)
- [Coding agents: MCP server, hooks, setup steps](#coding-agents-mcp-server-hooks-setup-steps)
- [Other CI systems](#other-ci-systems)
- [Comparing two versions: pflow compare](#comparing-two-versions-pflow-compare)
- [pflow init: a config from the code](#pflow-init-a-config-from-the-code)
- [ProvenFlow checked by ProvenFlow](#provenflow-checked-by-provenflow)
- [Limits as a CI gate](#limits-as-a-ci-gate)

## Quick start

**In the editor.** Choose File → Import code base…: it opens in a tab of its own, next to the
diagrams, and after the analysis the tab becomes the **Code base review**. Choose the folder in one
of two ways:
- **Choose folder…:** the browser reads the sources, `package.json` and `provenflow.config.json`,
  and sends them to the ProvenFlow server for the analysis. They are deleted afterwards.
  `node_modules` is not sent, so types from libraries are only partly known.
  - In Chrome and Edge, allow editing when asked: the browser writes the changes you apply
    (File System Access API).
  - Other browsers can only upload a read-only copy.
- **Type a folder path:** the folder is read in place, with its `node_modules`, which is more
  precise. This is available when the server is bound to localhost, which is the default;
  `PROVENFLOW_EXTRACT_PATHS=0` turns it off. A team server with sign-in offers it only when its
  configuration allows it ([desktop.md](desktop.md#hosting-the-editor-for-a-team)).

The tab then shows:
- the findings by category, with their fix and counterexample;
- the models, the patterns found, and the paradigm profile with the dependencies.

**Open model** opens a model in a new tab and checks it: the false property's Counterexample
button replays the run on the diagram. Each model keeps its own tab with its results. The
**Code report** button next to the tabs (or File → Code base report…) reopens the findings and the
list of models without importing again; the browser keeps both across reloads.
**Download report** saves `report.md`.

**From a terminal:**

```sh
npm install && npm run build
# nuXmv checks every property; without NUXMV_PATH an explicit-state checker covers the standard ones
NUXMV_PATH=/path/to/nuXmv npx pflow extract path/to/project
```

```
src/core/order.ts:8: error [property-violated] Order.status violates the property declared in
  provenflow.config.json: AG (state = 'cancelled' -> AG state != 'shipped')
  Counterexample: draft, Order.cancel -> cancelled, Order.pay -> paid, Order.ship -> shipped.
    fix: Follow the counterexample: the transition that breaks the property is the code to change.
src/core/order.ts:18: warning [stale-write-after-await] Order.pay sets Order.status to paid after
  an await, relying on a check made before it; other code (Order.submit, Order.cancel, Order.ship)
  can change Order.status meanwhile.
    fix: Re-check the state after the await before writing, e.g. `if (status !== 'submitted') return;`
src/ui/widgets.ts:7: warning [resource-leak] Poller can lose the interval held in this.timer ...
  Counterexample: idle, Poller.start -> held, Poller.start -> leaked.
...
10 files, 10 models, 31 properties (nuXmv): 5 error(s), 18 warning(s), 4 note(s).
Report: .provenflow/extract/report.md
```

(From the test fixture `packages/extract/test/fixtures/shop`, a small project with one bug of
each kind.)

The report folder also contains:
- the models as `.pflow` files: open one in the editor to see the diagram, check it and replay a
  counterexample;
- `report.sarif`, for GitHub code scanning;
- a test skeleton for each counterexample, to confirm the bug on the real code.

## Run it on ProvenFlow yourself

ProvenFlow ships its own `provenflow.config.json`, so it can check its own code in one command:

```sh
cd provenflow
npm install && npm run build
export NUXMV_PATH=/path/to/nuXmv      # optional: without it, the explicit-state checker is used
npm run check:code                     # = pflow extract . --fail-on warning
```

What you should see:
- about 160 files and 25 models (state machines of the Angular app, resource lifecycles, singleton
  contracts, the layer graph), and about 80 properties checked;
- about 130 warnings and 50 notes, nearly all of them functions over their language's complexity
  limit, mostly in the language front ends;
- `Baseline: 177 finding(s) accepted, 0 new.` and exit code 0. The repository's
  `provenflow-baseline.json` accepts today's findings; any new one fails.

The **Code quality** section of report.md lists the most complex functions; `pflow compare . --base
<ref>` shows how a change moves the measures.

In the editor, the same check is File → Import code base… with the path of your clone
(e.g. `/Users/me/git/provenflow`).

Then look at the results:
- **Read the report:** `open .provenflow/extract/report.md`.
- **See a model as a diagram:** run `npm start`, open http://localhost:3000, choose File → Open
  .pflow…, and pick for example `.provenflow/extract/models/machine-App.tab.pflow` or
  `lifecycle-TracePanel-interval-timer.pflow`. Then ▶ Check.
- **Make it fail:** break a rule and run it again. For example, import `@provenflow/server` from
  `packages/language/src/index.ts` (a layer violation). Or remove `this.disconnect();` at the
  start of `LiveLink.connect` in `packages/app/src/app/live-link.ts`: that is an EventSource leak,
  and the counterexample is `connect, connect`. The command exits with code 5 and names the file,
  the line and a fix.
- **With an LLM:** add `-- --llm anthropic:claude-sonnet-5 --llm-fixes 3` (with
  `ANTHROPIC_API_KEY` set), or `-- --llm ollama:<model>` for a local model. The report then shows
  the proposed patches, each marked verified or not.

The same command, `npx pflow extract <dir>`, works on any TypeScript/Python project. Without a
config it extracts and checks everything that needs no declared intent.

## Languages

| language | files | parsed with | state variables | resources tracked | singletons |
| --- | --- | --- | --- | --- | --- |
| TypeScript / JavaScript | `.ts` `.tsx` `.mts` `.cts` | TypeScript compiler + type checker | fields/variables typed as a union of string literals or an enum, `signal<T>`, `BehaviorSubject<T>`; Angular templates included | timers, listeners on window/document/process, EventSource/WebSocket, observers, RxJS subscriptions, child processes, temp dirs, Cytoscape | `@Injectable({ providedIn: 'root' })`, private constructor + static instance |
| Python | `.py` | Python's `ast` (python3 ≥ 3.10) | attributes set to `Enum` members, `Literal[...]` annotations, `status`/`state`-like attributes set to strings | `open()` outside `with`, temp dirs, `Popen`, locks, subscriptions | `__new__` |
| Java | `.java` | tree-sitter (v0.23.5) | fields typed with an `enum` | `FileReader`/streams/`Socket` (outside try-with-resources), locks, executors, timers, listeners | private constructor + static instance |
| Kotlin | `.kt` `.kts` | tree-sitter | properties typed or initialised with an `enum class` | readers/streams (outside `.use {}`), locks, timers/jobs | `object` |
| Groovy | `.groovy` `.gradle` | tree-sitter (optional semicolons added, lines kept) | fields typed with an `enum` | as Java | `@Singleton` |
| Scala | `.scala` `.sc` | tree-sitter (v0.26.2) | fields typed with a Scala 3 `enum` or a `sealed trait` of `case object`s | `Source.fromFile`, streams | `object` |
| C | `.c` `.h` | tree-sitter | globals and struct fields typed with an `enum` (also `typedef enum {...} name_t`) | `malloc`/`free`, `fopen`/`fclose`, sockets, `pthread_mutex_lock` | — |
| C++ | `.cpp` `.cc` `.hpp` … (`.h` when the project has C++) | tree-sitter | members typed with an `enum`/`enum class` | `new`/`delete`, `malloc`/`free`, `fopen`, `lock()`/`unlock()` | private constructor + static `instance()` |
| C# | `.cs` | tree-sitter | fields/properties typed with an `enum` | streams (outside `using`), `Timer`, `CancellationTokenSource`, `Monitor` | private constructor + static instance |
| Go | `.go` | tree-sitter | struct fields typed with a named type whose values are typed constants (`const ( Idle State = iota ... )`) | `os.Open`/`net.Dial` (without `defer Close`), mutexes, tickers/timers, `context.WithCancel` | `sync.Once` + package instance |
| Rust | `.rs` | tree-sitter | struct fields typed with an `enum` (writes in `impl` blocks, `Job { state: ... }` literals) | explicit leaks only (`Box::leak`, `mem::forget`, `into_raw`): ownership frees the rest | `OnceLock`/`OnceCell`/`Lazy`/`lazy_static!` |
| Swift | `.swift` | tree-sitter | properties typed or initialised with an `enum` (`.idle`) | `Timer.scheduledTimer`, `addObserver`, file handles | `static let shared` |
| Ruby | `.rb` | tree-sitter | `@state`-like instance variables set to symbols/strings (values from assignments and `case`/`when`) | `File.open` without a block, sockets, mutexes | `include Singleton` |
| PHP | `.php` | tree-sitter | properties typed with a PHP 8.1 `enum` | `fopen`/`fclose`, `curl_init`, `flock` | private `__construct` + static instance |
| R | `.R` `.r` | tree-sitter (r-lib v1.3.0) | R6 / Reference class fields set to strings (`self$state <- "running"`, `switch(self$state, ...)`) | `file()`/`url()`/`dbConnect()` without `on.exit(close(...))`, `sink`, graphics devices | — |

What is the same for every language:
- conditions (`if`/`else`, `unless`, `guard`, early returns), `switch`/`when`/`match`/`case`/`switch()`
  labels, and earlier writes in the same function give the states a write can happen in;
- class and method shape feeds the design-pattern checks: fluent `return this`/`self`, forwarding,
  "not implemented" bodies, observer collections;
- functions feed the paradigm rules: argument mutation, outer writes, effects, lambdas;
- imports feed the architecture checks. Java/Kotlin/Groovy/Scala package paths, C/C++
  `#include "..."`, Rust `use crate::`/`mod`, Go import paths, Ruby `require_relative`, PHP
  namespaces and R `source()` are resolved to project files.

In languages without exceptions (C, Go), a release is "not guaranteed" only when an early
`return` can skip it. The failure check right after the acquisition (`if (p == NULL) return`,
`if err != nil { return }`) is not counted.

Limits:
- **Types.** Only TypeScript is read with a type checker. In the other languages a field's type is
  what is written in its declaration, or the enum its values belong to. A field whose type is
  inferred from a function call is not recognised.
- **Grammars.** Grammars are best effort for very new syntax. For example, Kotlin's grammar comes
  from `tree-sitter-wasms` 0.1.13. Syntax errors stay local to the construct that has them.

## What is extracted and checked

See [Languages](#languages) for how each of the 15 languages is read.

### State machines

Any field or variable typed as a finite set of values becomes a machine. That includes:
- a union of string literals or an enum;
- an Angular `signal<Phase>` or an RxJS `BehaviorSubject<Phase>`;
- a Python `Enum` or `Literal[...]`, or a `status`/`state`/`phase`-like attribute set to string
  literals;
- a property of an interface when its name is state-like (`status`, `state`, `phase`, `mode`...).

Machines declared with XState, LangGraph, CrewAI Flows or python-transitions are read too.

| rule | severity | checked by |
| --- | --- | --- |
| `unreachable-state`: a declared value is never set (and code comparing against it is dead) | warning | nuXmv `EF state = v` |
| `cannot-settle`: from some state the machine never gets back to its initial or final states | warning | nuXmv `AG EF (initial \| final)` |
| `stuck-state`: a reachable state no code leaves, that does not look final | warning | model graph |
| `unhandled-state`: a `switch`/`match` over the variable misses values and has no default | warning | analysis |
| `stale-write-after-await`: a write after an `await` relies on a check made before it, while other methods write the variable | warning | analysis |
| `property-violated`: a property declared in the config is false | error | nuXmv |

The values a write can set come from the code:
- a literal (`this.mode = 'draw'`) sets that value;
- any other value of a finite union type (another field, an object's property, a function's
  result) can set every value of that type;
- a parameter written as is (`this.mode = mode`) takes the values its callers pass. A private method
  takes only those, since every call is in the code; a public method can also be called by code the
  analysis does not see, so it can set every value of the parameter's type;
- an Angular template writes through event bindings (`(click)="tab.set('home')"`) and two-way
  bindings (`[(mode)]="maskMode"` sets any value of `maskMode`'s type), and reads through `@if`,
  `*ngIf` and interpolations;
- an object passed to a call (`setViewState({ mode: 'gene' })`) or typed `Partial<...>` writes the
  fields it names; an object created whole gives them initial values.

A write whose values stay unknown (an `any`, or a computed value in a language without types) is
not assumed away: it goes to a state `computed`, whose attribute `code_value` is `unknown` and from
which every value of the type can follow. Reachability is checked twice, against what the code may
do (`EF state = v`) and against what it surely does (`E [ is_known(code_value) U state = v ]`, the
lower bound): a value only a computed write may set is **unknown**, neither reported unreachable nor
proved reachable, and the report's notes list such properties. `stuck-state` and `cannot-settle`
are not checked for that variable until the writes are known: the model's notes list them, and
`--llm` can resolve them. A field declared
without a value starts in `unset`, which is not a state it has to come back to.

### Resource lifecycles (typestate)

These resources are tracked, per owning class:
- timers (`setInterval`, and `setTimeout` kept in a field);
- listeners on `window`, `document` or `process`;
- `EventSource`/`WebSocket`, observers and Cytoscape instances;
- RxJS subscriptions;
- child processes, temporary directories, files and locks.

Each one gets a model with the states `idle`, `held`, `leaked` and `disposed`. Its events are the
class's public methods and dispose hooks (`ngOnDestroy`, `DestroyRef.onDestroy`, `dispose`,
`close`...), followed through the private methods they call.

A resource handed to code the analysis does not follow (the field passed to a call that is not one
of the class's methods, `registry.track(this.timer)`) goes to the state `handed_off`, where
`holds_resource` is `unknown`: the other code may release it or not. A leak found only through that
state is **unknown**, not reported.

| rule | severity | checked by |
| --- | --- | --- |
| `resource-leak`: the resource can be lost, i.e. acquired again while held, or held when the object is disposed or dropped | warning | nuXmv `INVARSPEC !(state = leaked)` |
| `release-not-guaranteed`: a function releases a temp dir, file or lock only on the normal path | warning | analysis (release outside `finally`/`with`) |
| `unremovable-listener`: an inline listener on a global target, which can never be removed | warning | analysis |

What the model knows about the code and the framework, so that it does not report what cannot happen:
- **guards**: an acquisition is not repeated while held when its function returns early on the
  handle (`if (this.sub) return;`), on a field the function sets itself (`if (this.busy) return;
  this.busy = true;`), or runs inside a check that none is held (`if (el && !this.observer)`). A
  method calling a guarded helper is guarded too;
- **hooks called once**: Angular calls `ngOnInit`, `ngAfterViewInit` and `ngAfterContentInit` once
  per instance;
- **dispose methods**: `ngOnDestroy`, `destroy`, `dispose`, `unsubscribe`, `detach`... (and `close`,
  `stop`, `disconnect`... for `Closeable`/`Disposable` classes);
- **releases kept in a closure**: `this.end = () => removeEventListener(...)` releases wherever
  `this.end()` is called;
- **listeners kept in a collection** (`this.listeners.push([type, listener])`) are not lost when
  more are added;
- **timeouts**: a pending `setTimeout` of an object without a lifecycle fires once and is gone;
- **elements the class creates**: a listener on a field that only ever holds a DOM element the class
  made itself (`this.button = document.createElement('button')`, or any call when the field or the
  assignment's `as` has an element type, `HTMLButtonElement`) goes with the element. A field given
  an element from outside (a parameter) is still followed.

### Design patterns

Patterns are recognised from the code's shape. Where a pattern has behaviour, the tool builds a
contract model for nuXmv to check.

| pattern | recognised by | checked | rule |
| --- | --- | --- | --- |
| Singleton | `@Injectable({ providedIn: 'root' })`, private constructor + static instance, Python `__new__` | never two instances (model: `none/one/many`); no `new` outside tests | `singleton-bypassed` |
| Observer | a method adds its parameter to a collection, another calls each element | an observer can always detach: `AG (attached -> EF detached)` | `observer-cannot-unsubscribe` |
| Builder | 3+ fluent methods returning `this`, plus `build()` | never builds unconfigured, unless `build()` validates | `builder-builds-unconfigured` |
| State | classes of one interface returning each other's instances | every state class is reachable | `unreachable-state` |
| Strategy | 2+ implementations of an interface or abstract class; function types | no implementation only throws (Liskov) | `strategy-not-implemented` |
| Adapter / Decorator | implements an interface and forwards most methods to a field | no forwarded method only throws | `adapter-incomplete` |
| Command | implementations with `execute()` | all can be undone if some can | `command-missing-undo` |
| Factory | `create*`/`make*`/`from*` returning new instances | products share a supertype | `factory-products-unrelated` |
| Facade | a package's entry module | other packages import only through it | `facade-bypassed` |
| Dispatch | a `switch` over a union (command kinds, strategy keys, message types) | every kind handled or an explicit default | `non-exhaustive-dispatch` |

A pattern declared in the config but not found is an error (`pattern-expected`), and the report
explains how to implement it. A comment just above a class declares it too:

```ts
// @pattern builder          (or: provenflow: pattern builder)
export class QueryBuilder { ... }
```

Each pattern found is graded by how it was recognised (the *recognised* column of Patterns):

| confidence | when | findings on it |
| --- | --- | --- |
| declared | in `patterns` of the config, or an `@pattern` comment | warnings and errors |
| structural | types or language constructs say so: `providedIn`, a private constructor, `implements`, a subscribe/notify pair over one collection | warnings and errors |
| heuristic | names and shapes only (builders, factories, commands, adapters, decorators) | notes, saying how to declare the pattern |

### Architecture

Imports are resolved by the TypeScript compiler, or by module paths for Python. They are grouped
by the layers of the config (by default, by top-level package).

- **`layer-violation`** (error): a layer imports one it may not use. Every offending import is
  listed.
- **`layer-cycle`** (error): a layer depends on itself through others. This is proved by nuXmv on
  the layer graph (`AG (state = L -> AX !EF state = L)`), and the counterexample is the import
  chain.
- **`import-cycle`** (warning): files importing each other in a cycle. Type-only imports don't
  count.
- **`facade-bypassed`** (warning): a deep import into another package, instead of its entry.
- A **dynamic import** (`import(name)`, `require(name)` with a computed name) leads the layer model
  to a state whose layer is `unknown`: a violation or cycle found only through it is **unknown**, and
  the notes say so.
- **`change-coupling`** (info): two files in different layers or packages that keep changing in the
  same commits, with no import between them: a dependency the code does not show. It comes from the
  git history; see [Ownership and change coupling](#ownership-and-change-coupling).

### Paradigm

Each layer gets a profile, reported whether or not a style is declared:
- how object-oriented or functional it is (methods against free functions);
- pure and higher-order functions;
- mutations per 100 lines;
- mutable globals;
- inheritance depth.

When the config declares a layer's style, these rules apply:

- **functional:**
  - `fp-mutates-argument`: an exported function changes its input;
  - `fp-writes-outer-state`;
  - `fp-mutable-global`;
  - `fp-class`: a class with mutable fields. Immutable classes are values and are allowed.
- **object-oriented:**
  - `oop-mutable-global`: state outside any object;
  - `oop-mutates-foreign-object`: "tell, don't ask".
- **all styles:**
  - `god-class`;
  - `deep-inheritance`;
  - `long-function` (note);
  - `many-parameters` (note).

### Taint analysis

ProvenFlow follows untrusted input to the places where it does harm with its own taint analysis of
TypeScript/JavaScript and Python. It needs no external tool and runs in every `pflow extract`, so
also on each save in the IDE plug-ins: one pass over each file, with no type checker. JavaScript
files (`.js`, `.jsx`, `.mjs`, `.cjs`, but not `*.min.js` or files over 1 MB) are read for this
analysis only.

The command line (`process.argv`, `sys.argv`) and `input()` are left out by default: whoever runs
the program controls them, so a script that deletes the folder named by its argument is not a
vulnerability (CodeQL leaves them out of its default threat model too). For a program that runs on
behalf of others, such as a command-line tool called by a web service, turn them on with
`"security": { "taint": { "localSources": true } }`.

| | TypeScript/JavaScript | Python |
| --- | --- | --- |
| **sources** | `req.query`, `req.body`, `req.params`, `req.headers`, `req.cookies` (also `request.`), `req.get()`/`req.header()`/`req.param()`, NestJS `@Query()`/`@Param()`/`@Body()`/`@Headers()` parameters | Flask/Django/FastAPI `request.args`, `.form`, `.json`, `.values`, `.data`, `.files`, `.cookies`, `.headers`, `.GET`, `.POST`, `.body`, `.query_params`, `.path_params`, `request.get_json()`; `<name>` and `{name}` route parameters (not `<int:...>` or ones annotated `int`), FastAPI `str` query parameters |
| `taint-command-injection` | `child_process.exec`/`execSync`; `spawn`/`execFile` with `{ shell: true }`; `shelljs.exec` | `os.system`, `os.popen`, `subprocess.*` with `shell=True`, `subprocess.getoutput` |
| `taint-code-injection` | `eval`, `new Function`, `vm.runIn*`/`new vm.Script`, `setTimeout(string)` | `eval`, `exec`, `compile` |
| `taint-sql-injection` | `query`, `execute`, `raw`, `exec`, `unsafe`, `$queryRawUnsafe`... on a database object, or with a query built from SQL text | `execute`, `executemany`, `executescript`, `raw` on a cursor, connection or session, or with SQL text; `sqlalchemy.text` |
| `taint-path-traversal` | `fs` reads, writes, deletes and listings (also `fs/promises`); `res.sendFile`/`res.download` without a `root` | `open`, `send_file`, `os.remove`/`unlink`/`listdir`, `shutil.*`, `FileResponse`, `Path(x).read_text()` and the like |
| `taint-xss` | `res.send`/`res.write`/`res.end` of a string, `innerHTML`/`outerHTML`, `document.write`, `insertAdjacentHTML` | `Markup`, `render_template_string`, `mark_safe`, `HTMLResponse`, `HttpResponse`, `make_response`; a string returned by a Flask view |
| `taint-open-redirect` | `res.redirect`, `res.location` | `redirect`, `HttpResponseRedirect`, `RedirectResponse` |
| `taint-deserialization` | `node-serialize`'s `unserialize`, `v8.deserialize` | `pickle`/`dill`/`marshal`/`jsonpickle` loads, `yaml.load` without a safe loader, `yaml.unsafe_load` |
| `taint-ssrf` | `fetch`, `axios`, `got`, `request`, `superagent`, `needle`, `undici`, `http(s).get`/`request` | `requests.*`, `httpx.*`, `urllib.request.urlopen` |
| **sanitisers** | `parseInt`, `parseFloat`, `Number`, `Boolean`, `Math.*`; `encodeURIComponent` (not for commands or SQL); `path.basename` (paths); `escape`, `escapeHtml`, `sanitizeHtml`... (HTML and SQL); `shell-quote` (commands) | `int`, `float`, `bool`, `uuid.UUID`; `shlex.quote` (commands); `html.escape`, `markupsafe.escape`, `bleach.clean` (HTML); `os.path.basename`, `secure_filename` (paths); `urllib.parse.quote` (HTML, URLs) |

The data is carried by assignments, `+`, template literals, f-strings, `%` and `.format`,
destructuring, members of objects and arrays, string methods (`trim`, `split`, `strip`...),
`path.join`/`os.path.join` and the functions of the same file: each function gets a summary (which
parameters reach which sinks, which ones its result carries), applied where it is called, so a
request field passed to a helper that runs it in a shell is found in the helper, with the call in
the path. Branches are followed separately and joined.

Some data cannot do harm and is not reported:
- **an allow-list check:** after `if (!ALLOWED.includes(mode)) return ...`, `if mode not in MODES:
  abort(400)`, `x === 'a' || x === 'b'`, `/^\w+$/.test(x)`, `re.fullmatch(...)` or a check such as
  `x.isalnum()`, the value is trusted (inside the `if` when the check is positive);
- **a parameterised query:** `db.query('... WHERE id = $1', [id])` and `cursor.execute('... = ?',
  (id,))` keep the query constant;
- **a fixed origin:** a URL or redirect built after a literal scheme and host (`https://api/items/` +
  id) or a fixed path (`/users/` + id, not `/` + x) cannot point elsewhere, so it is no SSRF or open
  redirect.

Each finding is an error at the sink. Its message names the source and the sink, and its steps
(the counterexample table in report.md, the path in the review comment, SARIF related locations)
go from the source through each variable, call and return to the sink:

```
src/server.ts:17: error [taint-command-injection] Untrusted data from `req.query` (line 29) reaches
`child_process.exec` without a sanitiser (command injection). An attacker can run any command on the server.

| step | state                 | code                                                 |
| 0    | req.query.args → args | const args = req.query.args as string; (src/server.ts:29) |
| 1    | runTool()             | runTool(args); (src/server.ts:30)                    |
| 2    | args                  | function runTool(args: string) { (src/server.ts:16)  |
| 3    | child_process.exec    | exec(`tool ${args}`); (src/server.ts:17)             |
```

When Semgrep or CodeQL report the same kind of problem on the same line (`semgrep:js-command-injection`,
`codeql:py/sql-injection`...), their finding is left out: the taint finding carries the whole path.
Their findings on other lines, and of other kinds, stay. So do theirs when the taint finding is
ignored (`ignore`) or not selected (`checks`): only a taint finding that is reported hides theirs.

Their markup findings (`innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`) are also left
out when the value written can only be the code's own text: literals, templates of constants, and
`const`s of the function, the module or a module of the project it imports, whatever the key read
from a constant table (`el.innerHTML = MODEL_INFO[id] ?? ''`, with `MODEL_INFO` an object of literal
strings). A parameter, a `let`, a call or a field keeps the finding.

`"security": { "taint": false }` turns the analysis off. Limits: data does not flow across files (a
handler in one module calling a helper in another is not followed), nor through fields set in one
method and read in another, through the callbacks of other libraries, or around a loop more than
once; only the frameworks and libraries above are modelled, and a sanitiser is recognised by its
name. Test files are not analysed. Findings that are not real go in `ignore` with a `reason`.

### Security, heap and memory safety: the analysers ProvenFlow drives

ProvenFlow does not re-implement heap or bounded model checking of code. Its own security checks
need no tool: a [taint analysis](#taint-analysis) within each file, and
[secrets and infrastructure as code](#secrets-and-infrastructure-as-code). For more it
runs the established tools when they are installed (found on `PATH`, or with `SEMGREP_PATH`, `INFER_PATH`,
`ESBMC_PATH`, `CBMC_PATH`, `CODEQL_PATH`), and their findings go into the same report, review,
fix and CI loop. Without them, a note says what installing each would add.

| analyser | install | languages | finds | rule prefix |
| --- | --- | --- | --- | --- |
| Semgrep, with the rules bundled in `packages/extract/rules/semgrep` | `pip install semgrep` | JS/TS, Python, Java, Go, C | taint from requests to `exec`, `eval`, SQL, file paths, `fetch`; XSS through `innerHTML`; unsafe YAML/pickle; disabled TLS checks; hard-coded secrets; `gets`, `strcpy`, format strings | `semgrep:` (category *security*) |
| CodeQL (opt-in: `"analyzers": { "codeql": true }`) | the CodeQL CLI | the languages CodeQL supports | the standard security queries, with data-flow paths | `codeql:` |
| Infer | a release from github.com/facebook/infer | C, C++, Objective-C, Java | null dereferences, leaks and other bugs *across calls* (Pulse), with the trace | `infer:` (category *heap*) |
| ESBMC or CBMC | esbmc.org, or the CBMC `.deb`/Homebrew | C, C++ | every free function, for every input: invalid pointers, array bounds, leaks, signed overflow, division by zero; loops unwound 8 times | `esbmc:` / `cbmc:` (category *memory*) |
| Kani | `cargo install --locked kani-verifier && cargo kani setup` | Rust | `cargo kani autoharness`: panics, overflows, memory safety of each function it can generate inputs for | `kani:` |
| any tool with SARIF output | | | `"analyzers": { "sarif": ["reports/eslint.sarif"] }` imports it | `sarif:` |

The model checkers of code also produce **proofs**: the *Tools & proofs* tab (and "Proofs about
the code" in report.md) lists each function as *proved* (no failure up to the bound), *refuted*
(a finding, with the failing trace as counterexample) or *unknown* (timeout, or code the tool
could not parse). A proof is bounded: it covers loops up to the unwinding bound and says nothing
about callers' preconditions, so `int first(int *v) { return v[0]; }` is refuted (a caller could
pass `NULL`) even if no caller does.

Semgrep's autofixes (`innerHTML` → `textContent`, `yaml.load` → `yaml.safe_load`, `verify=False`
→ `verify=True`, `gets` → `fgets`) become proposed changes, verified like quick fixes.

```json
"analyzers": {
  "semgrep": { "config": ["p/owasp-top-ten"] },
  "infer": { "build": "mvn -q compile" },
  "bmc": { "tool": "cbmc", "unwind": 12, "timeoutSec": 60, "maxFunctions": 100 },
  "kani": false,
  "codeql": true
}
```

Each is on when its tool is installed (except CodeQL, which is slow); `false` turns it off, and
`--no-analyzers` skips them all for one run.

### Installing the analysers

None of them is needed: without them ProvenFlow still extracts and checks its models, and the
*Tools & proofs* tab lists what each missing tool would add. Install the ones that match your
languages and what you want checked:

| install it if you want | tool | languages |
| --- | --- | --- |
| security and dataflow problems: injection (command, code, SQL), path traversal, SSRF, XSS, unsafe deserialisation, disabled TLS checks, hard-coded secrets, unsafe C string functions, with verified fixes for some | **Semgrep** | JS/TS, Python, Java, Go, C (the bundled rules); many more with registry rules |
| bugs that go through several functions: null dereferences, memory and resource leaks | **Infer** | C, C++, Objective-C, Java |
| proofs that C/C++ functions are memory safe for every input: no invalid pointer, out-of-bounds access, leak, signed overflow or division by zero (up to a loop bound); also confirms ProvenFlow's state-machine findings on C code | **ESBMC** or **CBMC** (one is enough; ESBMC is tried first) | C, C++ |
| the same for Rust: panics, overflows, memory safety | **Kani** | Rust |
| GitHub's security queries, with deeper data flow across files (slow, so opt-in; its CLI is free for open-source code and research) | **CodeQL** | most languages |

**macOS** (Homebrew):

```sh
brew install semgrep cbmc esbmc          # Semgrep, CBMC and ESBMC
brew install --cask codeql               # optional, then "analyzers": { "codeql": true }

# Infer: no Homebrew formula; Apple silicon only (on Intel Macs, use Docker or build it)
curl -fsSL https://github.com/facebook/infer/releases/download/v1.3.0/infer-osx-arm64-v1.3.0.tar.xz | tar -xJ -C ~/.local
export INFER_PATH=~/.local/infer-osx-arm64-v1.3.0/bin/infer    # or add its bin/ to PATH
```

**Linux** (Ubuntu/Debian, x86-64):

```sh
python3 -m pip install --user semgrep    # or: pipx install semgrep

# CBMC: the .deb of your Ubuntu release (22.04, 24.04, 24.04-arm64) from github.com/diffblue/cbmc/releases
curl -fsSLO https://github.com/diffblue/cbmc/releases/download/cbmc-6.11.0/ubuntu-24.04-cbmc-6.11.0-Linux.deb
sudo apt-get install ./ubuntu-24.04-cbmc-6.11.0-Linux.deb

# ESBMC (instead of, or besides, CBMC): unzip esbmc-linux.zip from github.com/esbmc/esbmc/releases
# and set ESBMC_PATH to its bin/esbmc

curl -fsSL https://github.com/facebook/infer/releases/download/v1.3.0/infer-linux-x86_64-v1.3.0.tar.xz | sudo tar -xJ -C /opt
export INFER_PATH=/opt/infer-linux-x86_64-v1.3.0/bin/infer
```

**Windows:** `pip install semgrep`; CBMC has an installer (`cbmc-*-win64.msi`) and ESBMC a zip
(`esbmc-windows.zip`) on their release pages. Infer has no Windows build: run it in WSL with the
Linux instructions.

**Rust (Kani)**, any system with Rust (`rustup`):

```sh
cargo install --locked kani-verifier && cargo kani setup
```

**How ProvenFlow finds them.** On the `PATH` of the ProvenFlow server (or of `pflow`), or at the
path in `SEMGREP_PATH`, `INFER_PATH`, `ESBMC_PATH`, `CBMC_PATH`, `CODEQL_PATH` or `KANI_PATH`.
Set these where the server starts, for example:

```sh
SEMGREP_PATH=$(which semgrep) CBMC_PATH=$(which cbmc) npm start
```

Then run the analysis again: **Tools & proofs** lists each tool that ran, with its version, and
the proofs; the tools still missing are listed under *Not installed*. In CI, the ProvenFlow GitHub
Action installs Semgrep (and CBMC with `cbmc: 'true'`); see `.github/workflows/ci.yml` for Infer.

**What each costs.** Semgrep takes seconds. Infer compiles the C/Java files it analyses (with
`clang` or `javac`; set `"infer": { "build": "mvn -q compile" }` when the files need the project's
build), so allow a minute on large projects. ESBMC/CBMC check each C/C++ function separately (up
to 60 by default, 30 s each at most, four at a time); raise `unwind` for deeper loops, lower
`maxFunctions` to go faster. CodeQL builds a database of the project first: minutes, which is
why it is off by default.

### Secrets and infrastructure as code

These security checks are ProvenFlow's own: they run in every analysis, with no tool to install,
on every file of the project that git lists (source files, and also configuration, Dockerfiles,
workflows and Terraform; `exclude` applies, `include` does not, as it lists source files). Their
findings are in the *security* category and go through the same report, review, SARIF, baseline
and gate as the others; the SARIF rules link here.

**Hardcoded secrets** (`hardcoded-secret`) in source code and configuration files (`.env`,
`.properties`, `.ini`, YAML, JSON, TOML, XML, Terraform, shell scripts, `.npmrc`, PEM and key
files; not Markdown, lockfiles, minified code or source maps):

- tokens of a known format: AWS access key ids (`AKIA…`, `ASIA…`) and secret access keys (40
  characters assigned to `aws_secret_access_key`), GitHub tokens (`ghp_`, `gho_`, `ghu_`, `ghs_`,
  `ghr_`, `github_pat_`), GitLab tokens (`glpat-` and the like), Slack tokens (`xoxb-`, `xoxp-`…)
  and webhooks, Stripe live keys (`sk_live_`, `rk_live_`), Google API keys (`AIza…`), Anthropic and
  OpenAI API keys, npm tokens, private keys in PEM blocks (`BEGIN … PRIVATE KEY` followed by the
  key), JWTs whose header names a signing algorithm, and connection strings with a password
  (`postgres://user:password@host`, MySQL, MongoDB, Redis, AMQP, SQL Server, FTP, SMTP, LDAP);
- random-looking string literals assigned to a name that holds a secret: one that ends with
  `password`, `passwd`, `pwd`, `secret`, `token`, `credentials`, `passphrase`, or with `api_key`,
  `apiKey`, `private_key`, `access_key`, `secret_key`, `client_secret` and the like, in any case
  style. "Random-looking" means at least 8 characters, no spaces, a Shannon entropy of at least 3
  bits per character with at least two kinds of character (lower case, upper case, digits,
  symbols), and not words joined by separators. In `.env`, properties, ini and YAML files, unquoted
  values count too.

Placeholders are not secrets: values containing `example`, `sample`, `changeme`, `placeholder`,
`your_…`, `dummy`, `fake`, `mock`, `test`, `redacted`, `replace`, `todo`, `password`, `secret`,
`xxxx`, `***`; templates (`${VAR}`, `{{ secrets.X }}`, `%(name)s`, `$VAR`, `<token>`); names of
environment variables (`API_KEY_FROM_ENV`); values made of one repeated character or with a run
such as `abcdef` or `123456`; the AWS documentation keys (`…EXAMPLE`); and connection strings to
`localhost`, or whose password is the user name or a development default (`postgres`, `root`,
`guest`…).

A secret in a source or configuration file is an **error**. In test files and fixtures (`test/`,
`*.test.ts`, `test_*.py`, `fixtures/`, `testdata/`, `mocks/`…) it is a **note**: such values are
usually fakes, but a real credential there is just as exposed.

**The secret is never printed.** Findings show its first four characters (two under 16 characters,
none under 10) followed by `********`: `ghp_********`, `AKIA********`. That is all that
reaches the report, SARIF, Code Quality, rdjson, the baseline and review comments. The fix:
remove it from the code, read it from the environment or a secret store at run time, and rotate
it, as it stays in the repository's history.

**Infrastructure as code** (`iac-…`):

| rule | where | finds | severity |
| --- | --- | --- | --- |
| `iac-docker-root-user` | Dockerfile, Containerfile | the final stage sets no `USER`, or its last `USER` is root (images tagged `nonroot` and `scratch` are not reported) | warning |
| `iac-docker-latest-tag` | Dockerfile | a base image with no tag or `:latest` (not `scratch`, earlier stages, `$ARG` images or digests) | warning |
| `iac-docker-add-url` | Dockerfile | `ADD https://…` without `--checksum` | warning |
| `iac-docker-curl-pipe-shell` | Dockerfile | `RUN curl … \| sh` (or `wget`, into `bash`, `python`…) | warning |
| `iac-docker-secret-in-env` | Dockerfile | `ENV` or `ARG` of a name that holds a secret: an error with a literal value, a warning without (build arguments are kept in the image history) | error, warning |
| `iac-gha-unpinned-action` | workflows, `action.yml` | `uses:` of an action or reusable workflow not pinned to a 40-character commit SHA (local `./` actions are not reported) | warning; note for GitHub's own `actions/*` and `github/*` |
| `iac-gha-pr-target-checkout` | workflows | a `pull_request_target` workflow whose `actions/checkout` step checks out the pull request's head (`github.event.pull_request.head.sha` or `.ref`, `github.head_ref`, `refs/pull/…`) | error |
| `iac-gha-write-all-permissions` | workflows | `permissions: write-all`, at the top or in a job | warning |
| `iac-gha-missing-permissions` | workflows | no top-level `permissions` and at least one job without its own: the token gets the repository's default permissions | note (the default depends on the repository's settings) |
| `iac-gha-script-injection` | workflows, `action.yml` | `${{ github.event.issue.title }}`, `….body`, `pull_request.head.ref`, `comment.body`, `head_commit.message`, `github.head_ref` and the other values an outsider chooses, inside a `run:` script or a github-script `script:` | error |
| `iac-tf-public-bucket` | `*.tf` | an S3 bucket ACL `public-read`, `public-read-write` or `authenticated-read`; a GCS bucket granted to `allUsers` or `allAuthenticatedUsers`; an Azure container with anonymous access, or an account allowing it | error |
| `iac-tf-open-security-group` | `*.tf` | ingress from `0.0.0.0/0` or `::/0` that covers port 22 or 3389 (or all ports): AWS security groups and rules, GCP firewalls, Azure network security rules | error |
| `iac-tf-unencrypted-storage` | `*.tf` | `aws_ebs_volume` and `aws_efs_file_system` without `encrypted = true`, `aws_db_instance` and `aws_rds_cluster` without `storage_encrypted = true`, ElastiCache without `at_rest_encryption_enabled = true` (EBS volumes are not reported when the file turns on `aws_ebs_encryption_by_default`; replicas and restores from snapshots inherit their source) | warning |

YAML and HCL are read line by line, by indentation and by braces, not with full parsers: values
passed through Terraform variables or modules, and anchors or expressions in YAML, are not
followed. Each check is on by default; turn one off in `provenflow.config.json`, or silence a
single finding with an `ignore` entry and its reason:

```json
"security": { "secrets": true, "iac": false }
```

### Confirmed on the code

A model finding is about the model. Where it can, ProvenFlow checks it on the real code, and the
finding says **✓ confirmed on the code**, **✗ not reproduced** or nothing:

| finding | how it is checked | languages |
| --- | --- | --- |
| a state-machine counterexample (`never-reaches`, `cannot-settle`, ...) | the calls of the counterexample are made on a real instance of the class (its dependencies replaced by permissive mocks), and the state read after each | TypeScript (run with tsx), Python (`unittest.mock`) |
| `stale-write-after-await` | the async method is started, the other writer called while it awaits, then it is let finish: the write that was lost is named | TypeScript, Python |
| `resource-leak` of a timer | the acquiring method is called twice and the running timers counted | TypeScript |
| `unreachable-state` of a C state variable | ESBMC/CBMC run a generated harness calling the file's functions in any order, 6 calls deep, and assert the value is never reached: *proved* confirms the finding, a trace refutes it (the model missed a transition) | C |

The replay runs the project's code, with timers and I/O mocked, in a child process with a
timeout; turn it off with `--no-confirm`. Only analyse code you trust to run.

### Regression tests from counterexamples

Each counterexample also becomes a test in `scenarios/`, next to the report. When the counterexample
can be driven on the real code (as the replay drives it) and reaching its last state is itself the
violation, the test makes the same calls and checks the property:
- a `resource-leak` of a timer: fewer than 2 timers may still run;
- a `stale-write-after-await`: the write made meanwhile must not be lost;
- a property such as `!(state = jammed)`: the state must not be reached.

The test fails while the bug is there and passes once it is fixed, so it can be moved among the
project's tests (TypeScript and JavaScript as vitest, Python as pytest) to keep the bug from coming
back. Its header has the counterexample, the property, the replay's verdict and the fix.

A `cannot-settle` property (`AG EF`) is broken by the missing way out, not by reaching the state.
Its test makes the calls of the counterexample, then looks for calls of up to 2 methods (none at
first) that bring the field back to one of its resting values, each sequence on a new instance (at
most 300 tries, made one at a time). The methods are read when the test runs, so the `reset()` or
`cancel()` a fix adds is found: those of the class and the classes it extends, and functions set on
an instance (`reset = () => …`), less those declared `private` or `protected` (or named with a
leading underscore in Python), which callers cannot use. The resting values are the machine's
initial values and the terminal states that provenflow.config.json declares when the test runs
(else those of the analysis), so declaring the last state terminal is a fix too. The test fails while
there is no way out and passes once there is. Because it calls the class's methods with stand-in
arguments, read it before moving it among the project's tests.

Counterexamples that cannot be driven this way (no class owns the state, a call the replay cannot
make) stay **skeletons**: the steps to replay, to finish by hand. report.md marks them.

### How often counterexamples are real: `pflow bench`

```sh
pflow bench ../app ../lib ../service -o precision.md
```

It analyses each folder, replays every counterexample on the code (not only the first 12, as an
analysis does), and counts per rule how many were confirmed, refuted, or could not run. The headline
is the share confirmed of those the code decided. A refuted counterexample is a false alarm of the
model (it is coarser than the code); one that could not run, because the class needs real
dependencies or a tool is missing, says nothing either way. `--json` gives the counts.

The replay runs the code of every folder given, so measure only code you trust to run.

`--labels <feedback.json>` also measures the findings people answered (see
[Answers to reviews](#answers-to-reviews-pflow-feedback)): per rule, how many were answered as false
positives, fixed or declined, and how many of the false positives the analysis **still reports**.
The file applies to the folder named like its repository. `--fail-on-labels` exits 5 when any false
positive is still reported.

This repository keeps such files in `bench/labels/`, each with the revision its answers were checked
against. `npm run bench:reviews` (after `npm run build`) clones each repository at that revision into
`.provenflow/bench/`, installs its dependencies without running their scripts, and runs the bench
with its labels: run it after changing a model, to see that no answered false positive comes back.

## Code quality: duplication, complexity, naming, dependencies, tests

These checks need no declared intent; their defaults come from each language's style guide and main
linter ([coding-standards.md](coding-standards.md)). Test files and generated files (marked
`@generated`, "do not edit"...) are left out.

### Duplicated code

| rule | severity | how |
| --- | --- | --- |
| `duplicated-code` | warning | The same token sequence in two places, with identifiers and numbers normalised (copies that differ only in names: Type-1 and Type-2 clones). Windows of tokens are hashed (Rabin-Karp) and grown to the largest match, as PMD CPD and jscpd do. Default: 100 tokens over 10 lines (SonarQube's thresholds). Strings stay as written, so lines that differ only in their text (messages, tables) are not copies; a run that only repeats a short pattern is not reported. |
| `similar-function` | warning | Two functions sharing 80% or more of their tokens (SourcererCC's measure, Type-3): the usual sign of a helper written again instead of reused, which coding agents do almost twice as often as people (MSR 2026). |
| `copied-internals` | warning | A clone (as `duplicated-code`) whose original lies inside another package, in a file other than the package's entry module (the `main` or `types` of its package.json, or the top-level `__init__.py`). The copy goes around the package's facade, often because what it needed is not exported, so the package can change or fix its own code without knowing about the copy. Reported instead of `duplicated-code` for that clone. Off with `"packageEntries": false`. |

Each finding names the other copy and how to reuse it. When the layer rules do not allow importing
it, the fix says to move the shared code to a layer both may import. When the other copy is inside
another package, the fix says to export it from that package's entry module and import it from
there.

```json
"duplication": { "minTokens": 100, "minLines": 10, "similarity": 0.8, "minFunctionTokens": 50, "tests": false }
```

### Complexity

Every front end measures each function: **Cognitive Complexity** (SonarSource whitepaper v1.7: +1
for each break in linear flow, `if`, `else if`, `else`, loops, `catch`, `switch`, `?:`, sequences of
`&&`/`||`, labelled jumps, recursion; plus the nesting level for nested structures), **cyclomatic
complexity**, and the deepest **nesting** of control structures.
- The TypeScript and Python front ends measure it on their own syntax trees.
- The tree-sitter languages measure it from node types the grammars name alike (`if_statement`,
  `for_statement`, `catch_clause`, `match_expression`...).
- An anonymous callback adds to the function it is in; a named inner function is measured on its
  own.

| rule | severity | default limit |
| --- | --- | --- |
| `cognitive-complexity` | warning | 15 (25 for C and C++, as clang-tidy and Sonar; per language in [coding-standards.md](coding-standards.md)) |
| `deep-nesting` | warning | 4 (3 to 5 by language) |

Both findings carry their measure. On a pull request, a function already over the limit fails only
if the change makes it worse ("Raised from 18 by this change").

```json
"complexity": { "cognitive": 15, "nesting": 4 },
"languages": { "python": { "complexity": { "cognitive": 12 } } }
```

**Hotspots.** Complex code nobody touches costs little; complex code changed every week is where
bugs and slow reviews come from. report.md ranks the functions to simplify first by their
Cognitive Complexity times the commits that changed their file in the last 12 months (`git log`).
Outside a git repository, or with `"hotspots": false`, it lists the most complex functions.

```json
"hotspots": { "months": 6 }
```

### Ownership and change coupling

The same `git log` as the hotspots (merge commits left out) says who knows the code and which files
depend on each other. Both are on in a git repository; report.md shows them in an **Ownership** and a
**Change coupling** section, and report.json has them under `quality.metrics.ownership` and
`quality.metrics.coupling`.

**Ownership.** For each file and each part (a layer of the config, else a package root, else the top
folder): the commits of the period, the number of authors, the main author and their share of the
commits. Authors are told apart by email, after the repository's `.mailmap`; names are shown as git
shows them, or as "author 1", "author 2"... (by number of commits) with `"anonymous": true`. Two
lists point at knowledge at risk:

- **Hotspots only one author changed** (bus factor 1): pair on them or review them with someone else.
- **Files of authors who left**: files at least half of whose commits were made by authors with no
  commit in the last `inactiveMonths` (default 3). Whoever changes them next should get to know them
  first.

**Change coupling.** Pairs of source files changed in the same commits: at least `minCommits` shared
commits (default 5), in at least `minConfidence` of their changes (default 0.5: shared commits over
the mean of both files' commits, as CodeScene and code-maat measure it). Commits of more than
`maxFiles` files (default 50: mass renames, reformatting) are left out, and so are test files. A pair
whose files are in different layers or packages, with no import between them (importing a package's
entry counts), is a `change-coupling` finding (info, or `"severity": "warning"`): the two must agree
on something the code does not show, such as a rule, a data format or an HTTP API. The other pairs
are listed in the report. Coupling within a part is usually cohesion.

```json
"hotspots": {
  "months": 12,
  "ownership": { "inactiveMonths": 3, "anonymous": false },
  "coupling": { "minCommits": 5, "minConfidence": 0.5, "maxFiles": 50, "severity": "info" }
}
```

`"ownership": false` or `"coupling": false` turns one off; `"hotspots": false` turns off all three.
The history is read for `pflow extract` and the editor's analysis, not for the copies a review or a
proposed change is checked on. `pflow trends` follows three of these measures: hotspots with one
author, files mostly by authors who left, and coupled files across parts.

### Naming conventions

Class, function, method and field names are compared with the style expected for their language
and kind of name. The expected style is, in order:
1. the config (`languages.<language>.naming`);
2. the project's own convention, when at least 80% of 8 or more names agree;
3. the language's style guide.

`naming-convention` findings are notes, with the name rewritten in the expected style (`parse_order_line`
→ `parseOrderLine`). Leading and trailing underscores and sigils do not count, nor the trailing `$`
that RxJS code gives observables (`changes$` is camelCase). The conventions applied are listed in report.md.

### Dependencies

| rule | severity | when |
| --- | --- | --- |
| `unknown-dependency` | error (warning for a TypeScript/JavaScript file when the project declares no dependencies at all) | A file imports a package that the manifest governing it does not declare, and that is not installed (TypeScript/JavaScript) or not in the manifest's lockfile (Python): the import fails, and the name may have been invented. LLMs suggest packages that do not exist, and attackers register those names ("slopsquatting"). |
| `undeclared-dependency` | warning | Installed (`node_modules`, or the Python manifest's lockfile) but not declared: it only works because another dependency brings it in. |
| `undeclared-script-dependencies` | info | A Python file imports packages, but neither a PEP 723 block nor any manifest from its folder up to the project root declares its dependencies, such as a helper script in a TypeScript repository. One note per file, with the block to add; whether the packages exist is not checked. |

What is read for each language:
- **TypeScript/JavaScript:** every `package.json` from the file's folder up, with workspace packages,
  `tsconfig` path aliases, ambient `declare module` and Node built-ins.
- **Python:** the manifest that governs each file, the message names it:
  1. the file's own [PEP 723](https://peps.python.org/pep-0723/) block (`# /// script` …
     `# dependencies = [...]` … `# ///`), which `uv run`, `pipx run` and `hatch run` install from;
  2. otherwise the nearest folder, from the file's folder up to the project root, with a
     `requirements*.txt`/`.in`, a `pyproject.toml` with a `[project]`, `[tool.poetry]` or
     `[dependency-groups]` table (one that only configures tools does not count), a `setup.cfg`
     with `install_requires`, a `setup.py` or a `Pipfile`.

  Names are compared as PEP 503 normalises them, with the usual import names of distributions
  named differently (`yaml` → `pyyaml`, `PIL` → `pillow`, `sklearn` → `scikit-learn`). The standard
  library is a fixed list (Python 3, removed modules included). What is installed is what the
  `uv.lock`, `poetry.lock` or `pdm.lock` beside the manifest installs. Neither `python3` on the
  PATH nor a virtual environment is read: they differ from one machine to the next (an IDE and CI
  would disagree, and baselines and review answers with them), and a package missing there says
  nothing about whether its name exists.
- **Go:** `go.mod`.

#### Dependency risks (OSV, licences)

**Known vulnerabilities and malware (OSV).** With `--osv` (or `"advisories": { "osv": true }`), the
exact versions the project installs are checked against the [OSV](https://osv.dev) database. They are read from
`package-lock.json`, `poetry.lock`, `uv.lock`, pinned `requirements*.txt` lines, `Cargo.lock`,
`go.mod`, `composer.lock` and literal versions in `pom.xml`.

| rule | severity | when |
| --- | --- | --- |
| `vulnerable-dependency` | error for critical and high advisories, warning for moderate, info for low | A locked version has known vulnerabilities. The finding names the advisories (GHSA, CVE) and the versions that fix them, on the lockfile's line. |
| `malicious-dependency` | error | A locked version is reported as malicious: an OSV `MAL-…` entry (the [OpenSSF malicious-packages](https://github.com/ossf/malicious-packages) feed) or an advisory with CWE-506 (embedded malicious code). Upgrading is not the fix: remove the package and rotate the credentials the machines that installed it could reach (developer machines, CI), as its install scripts may already have run. |

A package with both a malware report and ordinary vulnerabilities gets one finding of each rule.

In a review (`pflow review --new-only`, the Action), the base revision is analysed with its own
lockfiles, so a package the change locks, or a version it changes to, is new: a pull request that only
touches the lockfile is held to these checks and to the licence policy below.

**Reachability.** Each `vulnerable-dependency` and `malicious-dependency` finding says how the code
reaches the package, from the imports the front ends read (TypeScript/JavaScript, Python, Go and
Rust; nothing is said for Packagist and Maven packages):
- **imported** by a source file under the lockfile's folder: reachable at import level. The finding
  names the importing files (also as related locations in SARIF) and keeps its severity.
- **declared but not imported:** the project declares it, but no source file imports it. The
  severity stays, since a tool, a plugin or a script may still load it.
- **transitive:** only another package brings it in, and no source file imports it. The finding is
  a level less severe (error → warning → info) and names the chain of packages that brings it in
  when the lockfile records it (`package-lock.json`, `poetry.lock`, `uv.lock`, `Cargo.lock`,
  pip-compile's `# via` comments in `requirements.txt`; `go.mod`'s `// indirect` marks transitive
  modules without saying through which). The fix names the direct dependency to upgrade, or the
  package manager's overrides.

A malicious package stays an error whatever its reachability: its install scripts run whether the
code imports it or not.

Where an advisory lists the affected functions (Go's `imports[].symbols`, RustSec's
`affects.functions`, `affected_functions` in `ecosystem_specific` or `database_specific`), the
importing files are searched for calls of them by name, and the finding says whether any is called
and where. This is best effort: a call through an alias, a re-export or a dynamic import is not
seen, so it never changes the severity.

Only package names and versions are sent to osv.dev, never code. Local, linked and workspace
packages, packages from another registry than the public one, and names matching `private` are
never sent. Answers are cached for a day in `.provenflow/cache/osv`. When osv.dev cannot be reached,
a note says so and the analysis goes on.

```json
"advisories": { "osv": true, "private": ["@acme/*", "acme-*"] }
```

**Licences.** With a licence policy under `advisories.licenses`, every locked dependency's licence
is checked against it. This needs no network and no `--osv`. With neither `deny` nor `allow` there
is no check, so projects without a policy see no change. The JSON keys use the SPDX spelling
(`licenses`, as `license` in package.json); the findings and these docs say "licence".

```json
"advisories": {
  "licenses": {
    "deny": ["GPL-*", "AGPL-*", "SSPL-*"],
    "allow": ["MIT", "Apache-2.0", "BSD-*", "ISC"],
    "severity": "error",
    "dev": false
  }
}
```

- `deny` and `allow` hold SPDX ids or globs (`*` for any text), compared without case. A licence is
  accepted when no `deny` entry matches it and, if `allow` is given, an `allow` entry does. The
  deprecated `GPL-2.0+` also counts as `GPL-2.0`.
- SPDX expressions: an `OR` is accepted when one side is (you may choose that licence), an `AND`
  when every side is. `A WITH exception` matches entries for `A` and for the whole `A WITH
  exception`, and an `allow` entry naming the whole form overrides a `deny` of `A`.
- `severity` is the severity of `dependency-licence` (default error). `dev: true` also checks
  development-only dependencies (npm's `dev` packages, composer's `packages-dev`), which are left
  out by default. Names matching `private` are not checked.

| rule | severity | when |
| --- | --- | --- |
| `dependency-licence` | error (`severity`) | A locked dependency's licence is denied, or not in `allow`. The finding names the licence and the entry that rejects it, on the lockfile's line. |
| `dependency-licence-unknown` | info | Its licence cannot be read, or is not an SPDX expression (`SEE LICENSE IN EULA.txt`, free text): it cannot be checked. |

Where the licences come from, without the network:
- **npm:** the `license` field of `package-lock.json` (v2 and later), else the installed
  `node_modules/<name>/package.json` (`license`, or the old `licenses` list, as alternatives).
- **Python:** the installed distribution's `*.dist-info/METADATA`, from the project's `.venv`,
  `venv` or `env`, else from `python3`'s site-packages: `License-Expression` (PEP 639), else a
  short `License` field, else the `License ::` classifiers (as alternatives). Common names are
  turned into SPDX ids ("Apache Software License" → `Apache-2.0`); "BSD License" says no more than
  `BSD`, so allow it as `BSD` or `BSD*`.
- **PHP:** the `license` list of `composer.lock`.
- **Rust:** Cargo's registry cache (`~/.cargo/registry/src`, or `$CARGO_HOME`).
- Go and Maven record no licence locally: their packages are not checked.

When none of a lockfile's packages has a readable licence (the dependencies are not installed), one
note says so instead of a finding per package.

### Tests and coverage

ProvenFlow reads the coverage reports of the project's own test run: LCOV (Jest, Vitest, c8, nyc,
gcov, cargo-llvm-cov), Cobertura XML (coverage.py, pytest-cov, gcovr, coverlet) and JaCoCo XML.
Their paths are matched to the project's files, including absolute paths from another machine.

```json
"coverage": { "reports": ["coverage/lcov.info"], "severity": "warning" }
```

or `--coverage coverage/lcov.info` (repeatable).

| rule | severity | when |
| --- | --- | --- |
| `uncovered-change` | warning (configurable) | In a review: changed lines no test runs, grouped by function. |
| `change-without-test` | info (warning on agent-written lines) | In a review without a coverage report: functions changed by 3 lines or more, and no test file changed. |
| `untested-complex-function` | info | A function above half its complexity limit that no test runs at all. |
| `mutant-survived` | warning | With `--mutate N` or `pflow mutate`: a changed line was altered (see below) and every test still passed, so no test checks what it does. |

**Mutation testing of the changed lines** works as at Google (*Practical Mutation Testing at
Scale*):
- at most one mutant per changed line, and a cap per run (20 by default);
- lines with findings or without coverage first;
- no mutant on arid lines: logging, imports, comments, braces.

A mutant negates an equality, moves a boundary (`<` to `<=`), swaps `&&` and `||`, flips a boolean,
swaps `+` and `-`, or removes a negation. Text in strings and comments is never changed. Each mutant
runs the project's tests on a temporary copy, and the tests must pass on the unchanged code first.

```sh
pflow mutate . --base origin/main --max 20          # or: pflow review . --base origin/main --mutate 20
```

## Patterns and practices: the catalogue

The checks above are grouped into a catalogue of 37 entries that can be read and selected
([patterns-and-practices.md](patterns-and-practices.md) has every entry in full; `pflow catalogue`
prints it):

- **design patterns** (10, from the Gang of Four): Singleton, Observer, Factory, Strategy, Builder,
  Adapter, Decorator, State, Command and Facade. Each is recognised in the code and its breakings are
  reported.
- **principles** (15, most from *The Pragmatic Programmer*, 20th anniversary edition): DRY,
  Orthogonality, the Law of Demeter, Tell Don't Ask, No Global Data, Transforming Programming,
  Inheritance Tax, Dead Programs Tell No Lies, Assertive Programming, Finish What You Start, Shared
  State Is Incorrect State, Await Every Promise, Use the Safe API, Naming Things and Test to Code.
- **anti-patterns** (12, code smells and bug patterns): God Class, Long Function, Long Parameter
  List, Complex Function, Arrow Code, Cyclic Dependency, Commented-Out Code, Flag Argument, Language
  Trap, Suspicious Comparison, Dead Code and Magic Number.

Each entry follows the narrative form of Martin Fowler's
[Writing Software Patterns](https://martinfowler.com/articles/writingPatterns.html):
- a short noun-phrase name, and the solution first, in one sentence;
- the problem that triggers it;
- how it works;
- when to use it and when not to (for an anti-pattern: when it is reported and when it is
  acceptable);
- a small example, before and after;
- what ProvenFlow checks, and the sources.

Every finding of a rule an entry owns names that entry (`practice` in the JSON report). The entries
added with the catalogue are found in the text of the code, in every supported language:

| rule | entry | severity | when | automatic fix |
| --- | --- | --- | --- | --- |
| `empty-catch` | Dead Programs Tell No Lies | warning | `catch {}`, `except: pass`, `rescue` with no body, `if err != nil {}`; a block holding a comment is taken as deliberate | rethrows (`raise` in Python), for review |
| `commented-out-code` | Commented-Out Code | info | runs of `//` or `#` comments that read as code (not prose, not doc comments, not text in strings) | deletes the lines |
| `train-wreck` | Law of Demeter | info | a chain reaching through 3 objects or more (`order.customer.address.country.zone()`), apart from fluent calls and namespaces | |
| `flag-argument` | Flag Argument | info | a boolean parameter, apart from setters, toggles, predicates, constructors and overrides, and functions that every call found in the project passes a variable or a named argument (`track(id, reverse)`, `run(job, dry_run=True)`) | |
| `magic-number` | Magic Number | info | numbers not named where they appear (off by default) | |

The rules for common bugs and unsafe API calls in TypeScript, JavaScript and Python have their own
table, [below](#bug-and-unsafe-api-rules).

**Selecting entries.** All entries but Magic Number are checked by default. `checks` in
provenflow.config.json changes that:
- `"select"` replaces the default selection;
- `"skip"` removes entries from it.

`--checks` and `--skip` do the same on the command line. Leaving an entry out drops its findings, and
for a design pattern its recognised instances and contract models. Rules no entry owns (security,
state machines, dependencies, the analysers) always run.

```json
"checks": { "skip": ["flag-argument"] }
```

```sh
pflow extract . --checks dry,law-of-demeter,dead-programs-tell-no-lies
pflow catalogue --json                   # the entries, with "selected" for this project
```

**In the editor.** File → Import code base… has a **Patterns and practices to check** section. It
lists the catalogue by kind, each entry with its one-line solution, a checkbox, and **explain**
(the whole entry, with its example as a before/after diff). The selection is kept in the browser and
sent with the analysis. The review then has two more tabs:
- **Patterns & practices**: for each entry checked, the patterns recognised in the code and whether
  they hold, the principles not followed, the anti-patterns found, and the entry's explanation.
- **Edits by file**: every file with proposed changes, combined into one before/after diff.
  - Each change comes with its finding, the change made and the entry it follows, and a checkbox to
    leave it out. A change that an earlier one already changed is marked as a conflict.
  - The file's findings with no change yet can get one: **Propose (no LLM)** gives the automatic fix
    or a draft at the right place, and **LLM edit** asks the configured LLM. Both are verified like
    every proposed change.
  - **Apply** writes the combined file.

### Bug and unsafe-API rules

Common correctness bugs and unsafe API calls, for TypeScript, JavaScript and Python (test files left
out). TypeScript and JavaScript are checked on the syntax tree, and with the type checker for the
rules marked *typed*; Python on its statements, without python3. The security rules are patterns of
API use: whether untrusted input reaches the call is not followed. Each rule belongs to a catalogue
entry, so `checks` selects them by entry.

| rule | entry | severity | language | when | automatic fix |
| --- | --- | --- | --- | --- | --- |
| `commit-after-cancel` | Recheck Cancellation After Await | warning | TS/JS | in an async function that checks for cancellation (`.aborted`, `.throwIfAborted()`, `.isCancellationRequested`), a write outside the function (a field or outer variable set to a computed value, a call named `set…`, `add…`, `commit…`, `apply…`, `update…`, `remove…`, `push…` on one, or a free function so named) after an `await`, with no check since; `catch` and `finally` are cleanup; once per function | |
| `floating-promise` | Await Every Promise | warning | TS/JS, typed | a call returning a promise, as a statement, without `await`, `return`, `void`, `.catch` or `.then(…, onRejected)` | |
| `async-foreach` | Await Every Promise | warning | TS/JS | `forEach(async …)` | |
| `async-promise-executor` | Await Every Promise | warning | TS/JS | `new Promise(async …)` | |
| `deprecated-buffer-constructor` | Use the Safe API | warning | TS/JS | `new Buffer(…)` | `Buffer.alloc` / `Buffer.from` |
| `string-timer` | Use the Safe API | warning | TS/JS | `setTimeout`, `setInterval` or `setImmediate` given a string | |
| `insecure-random` | Use the Safe API | warning | both | `Math.random()` or `random.*` stored under a secret's name (token, password, salt, nonce, otp, API key, session id) | |
| `weak-password-hash` | Use the Safe API | warning | both | `createHash('md5'/'sha1')`, `hashlib.md5`/`sha1` next to a password | |
| `tls-verification-disabled` | Use the Safe API | warning | both | `rejectUnauthorized: false`, `NODE_TLS_REJECT_UNAUTHORIZED = '0'`, `verify=False`, `check_hostname = False`, `ssl.CERT_NONE`, `ssl._create_unverified_context` | |
| `redos-regex` | Use the Safe API | warning | both | a regular expression repeating a group of repeated parts, `(a+)+`, `(\w+\s?)*` | |
| `unsafe-yaml-load` | Use the Safe API | warning | Python | `yaml.load` without a safe loader | `yaml.safe_load` |
| `unsafe-deserialization` | Use the Safe API | warning | Python | `pickle`, `cPickle`, `dill`, `marshal` loads, `shelve.open`, `jsonpickle.decode` | |
| `subprocess-shell` | Use the Safe API | warning | Python | `subprocess.run`/`call`/`Popen`/`check_*` with `shell=True` | |
| `insecure-temp-file` | Use the Safe API | warning | Python | `tempfile.mktemp()` | |
| `naive-utc-datetime` | Use the Safe API | info | Python | `datetime.utcnow()`, `utcfromtimestamp()` | |
| `for-in-array` | Language Trap | warning | TS/JS, typed | `for…in` over an array | |
| `array-delete` | Language Trap | warning | TS/JS, typed | `delete` of an array element | |
| `numeric-sort-without-comparator` | Language Trap | warning | TS/JS, typed | `sort()` of numbers without a comparator | |
| `parseint-without-radix` | Language Trap | info | TS/JS | `parseInt(text)` | adds `, 10` where that keeps the result: a number, or a string whose known start is not `0x` (none for `parseInt(text)`) |
| `mutable-default-argument` | Language Trap | warning | Python | a default of `[]`, `{}`, `list()`, `dict()`, `set()`… | |
| `assert-on-tuple` | Language Trap | error | Python | `assert (condition, "message")` | removes the parentheses |
| `fstring-without-placeholders` | Language Trap | info | Python | `f"…"` with no `{…}` | drops the `f` |
| `nan-comparison` | Suspicious Comparison | warning | both | `x === NaN`, `x == float("nan")`, `x == math.nan` | `Number.isNaN` |
| `self-comparison` | Suspicious Comparison | info | TS/JS | `a.b === a.b`; `x !== x` is a hidden NaN test | `Number.isNaN(x)` for `x !== x` (the same result) |
| `invalid-typeof` | Suspicious Comparison | error | TS/JS | `typeof x === 'strng'` | |
| `negated-instanceof` | Suspicious Comparison | error | TS/JS | `!x instanceof T`, `!key in object` | `!(x instanceof T)` |
| `assignment-in-condition` | Suspicious Comparison | warning | TS/JS | `if (a = b)` (a second pair of parentheses says it is meant) | |
| `loose-equality` | Suspicious Comparison | info | TS/JS | `==` or `!=` against `0`, `''`, `'0'`, `true`, `false`, `[]` | `===` / `!==` |
| `literal-identity-comparison` | Suspicious Comparison | warning | Python | `x is "a"`, `x is not 1` | `==` / `!=` |
| `none-equality` | Suspicious Comparison | info | Python | `== None`, `!= None` (not in ORM `filter`/`where` calls) | `is None` / `is not None` |
| `boolean-equality` | Suspicious Comparison | info | Python | `== True`, `== False` (not in ORM calls) | |
| `unreachable-code` | Dead Code | warning | both | statements after `return`, `throw`/`raise`, `break` or `continue` (hoisted declarations apart) | deletes them |
| `self-assignment` | Dead Code | warning | both | `x = x`, `this.a = this.a` | |
| `duplicate-key` | Dead Code | warning | TS/JS | a key given twice in one object literal | |
| `duplicate-case` | Dead Code | warning | TS/JS | a `case` label given twice in one `switch` | |
| `identical-branches` | Dead Code | warning | TS/JS | `if`/`else` or `?:` with the same code in both branches | |
| `debugger-statement` | Dead Code | warning | both | `debugger;`, `breakpoint()`, `pdb.set_trace()` | deletes the line |
| `switch-fall-through` | Assertive Programming | warning | TS/JS | a non-empty `case` running into the next without `break`, `return`, `throw` or a `// falls through` comment | |
| `lost-error-cause` | Dead Programs Tell No Lies | info | both | a handler throwing a new error without the caught one (`{ cause }`, `raise … from e`) | passes the cause |
| `return-in-finally` | Dead Programs Tell No Lies | warning | both | `return` in a `finally` block | |
| `bare-except` | Dead Programs Tell No Lies | warning | Python | `except:` | `except Exception:` |
| `builtin-shadowing` | Naming Things | info | Python | a variable, parameter or function named `list`, `dict`, `str`, `len`, `sum`, `max`, `open`… (class attributes apart) | |

## How it works

```
source ──► facts (TypeScript checker · Python ast) ──► models ──► nuXmv ──► findings ──► report
                                                          ▲                   │
                                         provenflow.config.json        optional LLM: resolve,
                                                                        suggest, patch → re-check
```

1. **Facts.** The TypeScript front end builds one program over the project, so the type checker
   knows the type of every expression. That is how `this.status.set(x)` is recognised as a write
   of a `WritableSignal<'idle' | 'running'>`. Angular templates are included: each event handler
   and binding (`(click)="tab.set('model')"`, `@if (tab() === 'model')`) becomes a method of its
   component, and its facts are reported at the template's line. The Python front end runs
   `python3` on the files. Both produce the same facts (`packages/extract/src/ir.ts`), so every
   analysis after that is language-independent.
2. **From which states does a write happen?** From the conditions around it: `if`, ternaries, `&&`
   and `||`, `case` labels (including fall-through), `includes` on literal arrays, and early
   returns (`if (status !== 'draft') return;`). Earlier writes in the same function count too
   (`status = 'loading'; … status = 'done'`), and so does `try`/`catch` (the try block may have run
   partly). Without any of these, the write can happen in any state.
3. **Computed values.** When a function writes one of its parameters (`this.state = to`), the
   values come from the literal arguments at every call site. Any value still unknown leaves the
   write out of the model, is listed in the model's notes, and lowers the severity of that
   machine's reachability findings to notes. It is also what the LLM step is asked about.
4. **`await`.** A write that follows an `await` without re-checking the state is modelled as
   possible from any state when other methods also write the variable: that is what can really
   happen. It is also reported as `stale-write-after-await`.
5. **Models and properties.** Every model is an ordinary ProvenFlow diagram, run through the same
   nuXmv generator as a drawn one. Every property records the finding it stands for.
6. **Verification.** nuXmv checks the models. Each false property becomes a finding, and its trace
   is replayed as code events ("Poller.start → held, Poller.start → leaked", with the file and
   line of each step). Without nuXmv, an explicit-state checker decides the standard properties.
   Properties from the config or the LLM are then reported as not checked.

## What the results mean (soundness)

A model is an **abstraction** of the code: conditions the tool cannot read (on other variables,
on data) are dropped, so the model can do more than the code.

- **A property proved by nuXmv** ("never leaked", "no layer cycle") holds for every run of the
  model. It holds for the code too, *as far as the model captures it*. What it does not capture:
  - writes through aliases or reflection;
  - state changed by code outside the project;
  - computed values that stay unresolved (listed in the model's notes; the variable's reachability,
    stuck states and settling are then not checked at all).
- **Unknown** is the third verdict. A property refuted only by a counterexample through a state
  whose value the code computes at run time (a `computed` write, a `handed_off` resource, a
  dynamic import) is neither proved nor reported; the notes list it. A lower bound on what the code
  surely does decides reachability: what is reached without passing through an unknown state is
  reached for sure. The same holds in `.pflow` diagrams, whose states can leave an attribute
  `unknown` ([the `.pflow` language](../README.md#the-pflow-language)).
- **A counterexample** is a run of the model. The code may not allow it, because of a condition on
  another variable. That is why each counterexample comes with a test skeleton in `scenarios/`:
  - replay the calls on the real code;
  - if the expectation fails, the bug is real;
  - if it passes, add the missing guard to the config (a terminal state, or a property that uses
    it) and the finding goes away.
- **Patterns** are recognised by their shape, so a class can be misread. Declare the patterns you
  intend in the config: then they are checked, not guessed.
- **Structural and paradigm rules** are heuristics with thresholds. Record accepted exceptions,
  with the reason, in `ignore`.

## provenflow.config.json

Everything is optional. Without a config you still get the machines, lifecycles, patterns,
cycles and paradigm profiles.

```json
{
  "include": ["src/**"],
  "exclude": ["**/test/fixtures/**"],
  "layers": [
    { "name": "core", "paths": ["src/core/**"], "mayImport": [], "style": "functional" },
    { "name": "ui", "paths": ["src/ui/**"], "mayImport": ["core"], "style": "object-oriented" }
  ],
  "packageEntries": true,
  "patterns": [{ "subject": "Session", "pattern": "singleton" }],
  "machines": {
    "Order.status": {
      "terminal": ["shipped", "cancelled"],
      "specs": ["AG (state = 'cancelled' -> AG state != 'shipped')"]
    }
  },
  "ignore": [{ "rule": "fp-class", "subject": "Parser", "reason": "Compiler visitor, never shared." }],
  "limits": { "classMethods": 30, "classLines": 600, "functionLines": 80, "inheritanceDepth": 3, "functionParams": 6 },
  "languages": {
    "typescript": {
      "limits": { "functionLines": 50, "functionParams": 7 },
      "complexity": { "cognitive": 15, "nesting": 4 },
      "naming": { "class": "PascalCase", "function": "camelCase", "method": "camelCase", "field": "camelCase" }
    }
  },
  "duplication": { "minTokens": 100, "minLines": 10, "similarity": 0.8 },
  "coverage": { "reports": ["coverage/lcov.info"] },
  "hotspots": { "months": 12 },
  "advisories": { "osv": true, "private": ["@acme/*"] },
  "history": ".provenflow/history.jsonl",
  "c4": { "model": "docs/c4/workspace.dsl" },
  "mutation": { "test": "npm test", "max": 20 },
  "baseline": "provenflow-baseline.json",
  "agents": { "failOn": "warning", "requireTests": true, "deontic": [{ "forbidden": "new-dependency", "unless": ["lockfile-changed", "osv-checked"] }] },
  "review": { "feedback": "provenflow-feedback.json", "minPrecision": 0.5, "minFixed": 0.5, "minAnswers": 5, "rules": { "long-function": "inline" } },
  "checks": { "skip": ["flag-argument"] },
  "security": { "secrets": true, "iac": true, "taint": true }
}
```

- `machines[name].specs` are LTL or CTL properties over `state`. Values can be written as in the
  code (`state = 'no-machine'`) or as model ids.
- `terminal` lists the states in which the machine may rest. It replaces the naming heuristic
  (`done`, `failed`, `idle`...) for "can settle" and "stuck".
- `patterns[].pattern` is one of `singleton`, `observer`, `factory`, `strategy`, `builder`,
  `adapter`, `decorator`, `state`, `command` and `facade`.
- `ignore` entries match on `rule`, and optionally on `subject` and on a `file` glob. Give a
  `reason`: the file then documents the design decisions.
- `languages` holds the coding standards of each language: size limits, complexity limits and
  naming. They take precedence over the project-wide `limits`, `complexity` and `naming`.
  `pflow init` writes them from [coding-standards.md](coding-standards.md).
- `duplication`, `complexity` and `naming` set or turn off (`false`) those checks; `dependencies:
  false` turns off the dependency check.
- `coverage.reports` lists the coverage reports to read; `mutation` sets the test command and the
  number of mutants.
- `hotspots.months` is how much git history weighs the hotspots (`false`: none), and
  `hotspots.ownership` and `hotspots.coupling` set (or turn off) [ownership and change
  coupling](#ownership-and-change-coupling);
  `advisories` turns on the OSV check, lists private package names never sent and sets the licence
  policy (`licenses`); `history` is
  where each run's measures go (`false`: nowhere); `c4.model` is the C4 model compared with the code
  (found under `docs/` by default; `false` turns the comparison off).
- `baseline` is the file of accepted findings (default `provenflow-baseline.json` when it exists).
- `agents` sets how lines written by coding agents are held: `failOn`, `requireTests`, `authors`
  (extra patterns that recognise an agent), `traces` (where the Agent Trace records are, default
  `.agent-trace`), and `deontic`, the policies their lines must keep (see
  [Deontic policies for agent-written code](#deontic-policies-for-agent-written-code)).
- `review` sets what a pull-request review comments on inline: the answers file (`feedback`,
  `false` for none), the share of answered findings a rule needs to have been real (`minPrecision`),
  the share of its real answered findings that must have been fixed (`minFixed`), both after
  `minAnswers` answers, and `rules` placed `inline` or in the `summary` whatever the answers say. See [Answers to reviews](#answers-to-reviews-pflow-feedback). `summary: true` adds the LLM's
  summary of the change to the review (see [Summary of the change](#summary-of-the-change-written-by-an-llm)).
- `checks` selects the entries of the [patterns and practices catalogue](#patterns-and-practices-the-catalogue)
  to check: `select` replaces the default selection, `skip` removes entries from it.
- `security` turns ProvenFlow's own security checks on or off: `secrets` (hardcoded secrets),
  `iac` (Dockerfiles, GitHub Actions, Terraform) and `taint` (the [taint analysis](#taint-analysis));
  all are on by default; `"taint": { "localSources": true }` also follows the command line and
  `input()`. See [Secrets and infrastructure as code](#secrets-and-infrastructure-as-code).

## Code changes: quick fixes, review, apply

A finding can come with a proposed change: whole files, before and after. Changes come from two
sources:
- **Quick fixes:** deterministic, from `--fix`, or "Propose quick fixes" in the editor (on by
  default there).
- **The LLM:** `--llm ... --llm-fixes N`, or "Also ask an LLM" in the editor; the keys stay on the
  server.

Every change is applied in memory, and the whole analysis runs again on the changed files (with
the analysers, on those files). Then the change is applied to a temporary copy of the project
(dependencies such as `node_modules` are linked, not copied), which is **built or type checked**:

| project | check |
| --- | --- |
| TypeScript | `npm run typecheck` if the package has it, otherwise `tsc --noEmit` |
| Python | `python3 -m py_compile` of the changed files |
| Go, Rust | `go build ./...`, `cargo check` |
| Java, Kotlin, Groovy | `mvn -q -o compile`, or `./gradlew compileJava` |
| C#, C, C++ | `dotnet build`, `clang -fsyntax-only`, `clang++ -fsyntax-only` |

Tests run too when asked: `"verification": { "test": "auto" }` (npm test, pytest, go test, cargo
test, mvn test) or a command of your own; `"build"` replaces the detected build command (`""`
turns it off). A check that already fails on the unchanged project is reported, not held against
the change.

A change is marked **✓ verified** only if the finding is gone, no new warning or error appears,
and the checks pass. The review shows each check (✓ type check, ✗ Python compile, with its
output). Nothing is written to your files until you apply a change.

| finding | quick fix | behaviour |
| --- | --- | --- |
| `unhandled-state`, `non-exhaustive-dispatch` | the missing values become explicit cases that do nothing (`case 'x': break; // pflow: ...`, Go `case A, B:`, Python `case A \| B: pass`), spelled like the existing labels (`State.X`, `State::X`, `'x'`) | unchanged: those values did nothing before either; the choice is now visible |
| `stale-write-after-await` | `if (<state> !== <value checked before>) return;` just before the write (TypeScript/JavaScript, Python) | returns early when another method changed the state during the await |
| `unreachable-state` (a declared value nothing sets, tests or handles) | the value is removed from its declaration: union type, enum (TypeScript, Python, Java, Kotlin, Groovy, Scala, C, C++, C#, Go, Rust, Swift, PHP) | unchanged: no code used it. Values still tested somewhere are left alone (that branch is dead code to remove by hand) |
| `stuck-state`, `cannot-settle` | the state is declared final in `provenflow.config.json` (`machines[...].terminal`, keeping the final states already assumed) | the code is unchanged; accept it only if the state really is final, otherwise add the transition out of it |
| `resource-leak` | release the previous resource before acquiring again (`clearInterval`, `close()`, `disconnect()`, `unsubscribe()`), and add `dispose()` (`ngOnDestroy` for Angular components) releasing it (TypeScript/JavaScript) | the resource can no longer be lost |

In the editor, **Review change** opens a side-by-side view:
- original on the left, proposed on the right, with the changed lines and characters highlighted,
  and unchanged regions folded;
- the right side is editable;
- **Apply** writes it to the file, but only if the file still matches what was analysed.
  - For a folder opened in the browser (Chrome/Edge), the browser writes it.
  - For a folder analysed by path, the server writes it (`POST /api/apply`, 409 if the file
    changed).
  - Otherwise the review says why Apply is not available: an uploaded copy, or a server restarted
    since the analysis.
- **Verify this version** checks the right-hand text, with your edits, exactly like a proposed
  change: the analysis runs again on the changed file (in memory, nothing is written), the finding
  must be gone and nothing new appear, and the project must still build or type check on a copy.
  The badge becomes ✓ verified or ✗ not verified, with the reason and the check output;
- **New LLM fix** asks the LLM for another change (see *LLM fix* below);
- **Download file** and **Copy** give you the text;
- **Run the analysis again (changed files)** checks the project with the change, incrementally:
  - the models of the whole project are extracted and checked again (they span files, and this
    part takes seconds);
  - the analysers, the verification of proposed changes and the replays on the code run only for
    the files changed since the last run, and for findings that are new;
  - everything else (proposed changes and their verification, confirmations, analyser findings on
    unchanged files) is kept from the last run, and the report says how much was kept;
  - a change of `provenflow.config.json` or of the options (quick fixes, LLM, analysers) makes it
    a full run, and **Run the full analysis** is always one click away.

  A new analysis of a folder by path works the same way: the path field keeps the folders
  analysed recently (the last one filled in), and for one of them **Reuse the last analysis of
  this folder** (ticked by default) redoes only what changed since.

  On a 200-file Angular project, a full run with 20 proposed changes took 220 s; the re-run after
  applying one of them took 20 s.

**Findings and models.** A model is what was extracted from the code, and its properties say
what the code should satisfy. A finding is a problem. Most findings are a property that nuXmv
found false; the others come from direct checks (missing cases, layers, style).

In the editor, **Models → Properties** shows every property of a model:
- its verdict, and for a false one the finding with its explanation and fix;
- **Review the code change**, when a change is proposed;
- **Model after the change:** the model re-extracted from the changed code, next to the current
  one (`.pflow` side by side), with the false properties before and after.

A change's patch carries these model diffs (`suggestedPatch.models` in report.json).

The **Code changes** tab lists every proposal with its verification. **Apply all** applies every
verified change in one go, or all changes with the box ticked:
- each change is applied as its search/replace edits on top of the previous ones, so several
  changes to the same file combine;
- removals come first, and a change that adds a value another change removes is skipped;
- a change whose text was already replaced is skipped and listed as a conflict
  (`POST /api/apply-edits`);
- afterwards, **Run the analysis again** for up-to-date proposals. From the terminal, `--fix`
writes each change to `fixes/NN-rule/` (the changed files and `change.patch`), and report.md shows
the diff.

## Fix (no LLM), one finding at a time

**Fix (no LLM)** is on every finding that has no proposed change yet. Without an LLM call, it
gives the change the analysis can make itself, opened in the review before/after:
- when one of the automatic fixes applies to the finding (the quick fixes above; an analysis
  proposes at most 20, so later findings get theirs here), that fix, verified;
- otherwise a **draft**: the finding's suggested fix written as a comment at the line to change
  (`// TODO(pflow <rule>): …`). Write the change on the right in its place, then **Verify this
  version**; the draft itself is never marked verified, since it changes nothing yet.

## LLM fix, one finding at a time

Each warning or error without a verified change has an **LLM fix** button. The LLM (the one
chosen for the analysis, or the first configured in Help → LLM settings) gets:
- the finding, its **suggested fix** (the *Fix:* line), and the counterexample as calls in the code;
- the whole file, with line numbers, when it is up to 600 lines (otherwise the 120 lines around
  the finding), and the related places in other files.

While it works, the finding shows what it is doing: the step (writing the change, verifying it),
its **thinking** as it is written (when the model gives it: turn it on in LLM settings, *Show the
model's thinking*, with a token budget; a model without thinking is asked again without it), the
answer, and the **token usage** (input, output, thinking). The review keeps them next to the
change. The server also writes one line per LLM call to its log, for example:

```text
[llm] anthropic:claude-sonnet-5 fix resource-leak on Poller: 3210 input + 812 output tokens (540 of them thinking), 14.2 s
```

so `tail -f` on the server's output follows every call, including those of an analysis with an
LLM (whose totals are also in report.md).

It answers with exact search/replace edits. ProvenFlow turns them into the changed files and
their diff, and verifies them like the quick fixes (the analysis again on the changed files, then
the build or type check on a copy). The review then opens: the code before and after side by side,
the LLM's explanation, and the verdict. Edit the right side and **Verify this version**, ask for
a **New LLM fix**, or **Apply** it. Each click asks the LLM again (these answers are not cached).

A change the checks reject is not thrown away for a fresh guess: the LLM gets it back with the
checks' **RepairFeedback** (the property it left false and what must hold or must not be reached,
the counterexample by file and line, the build's errors, the new findings it caused, and the
files, lines and invariants the next change may touch) and tries again, up to three changes in
all. The steps show each rejection. However many attempts it took, the change is verified only by
re-running the checks on it.

The same from the API: `POST /api/fix { path | files, finding, llm, repairAttempts? }`
(`repairAttempts` from 1 to 10, default 3; or `how: 'analysis'` for the fix without an LLM), whose
answer carries each rejected attempt's feedback in `suggestedPatch.repair`, and `POST /api/verify-change { path | files, finding, changed: [{ file, after }] }`
for your version. A folder the server did not analyse itself (the IDEs analyse with `pflow extract`)
is analysed with the first request; the next ones reuse that analysis while no source file changed,
and otherwise redo only the changed files. The VS Code extension and the JetBrains plugin use these
to fix any finding in a diff ([docs/vscode.md](vscode.md#fixes), [docs/jetbrains.md](jetbrains.md#fixing-a-finding-in-a-diff)).

## LLM assistance, verified

In the editor, **Help → LLM settings (API keys)…** holds:
- the key, model and address for Anthropic, an OpenAI-compatible server, or Ollama (no key);
- for an Anthropic key that is not scoped to a workspace, the **workspace ID** (Claude Console →
  Settings → Workspaces), sent as the `anthropic-workspace-id` header (`ANTHROPIC_WORKSPACE_ID` in
  the environment);
- which provider to offer first in the Code base review;
- a **Test** button for each provider.

The settings go to the ProvenFlow server on this computer, which only accepts them when it is
bound to localhost. Keys are never shown again in clear. "Remember on this computer" saves them in
`~/.config/provenflow/llm.json` (mode 600; `PROVENFLOW_SETTINGS` changes the path). Settings made
here take precedence over the environment variables below.

```sh
ANTHROPIC_API_KEY=... pflow extract . --llm anthropic:claude-sonnet-5 --llm-fixes 5
OPENAI_API_KEY=... pflow extract . --llm openai:<model>      # or any OpenAI-compatible server: OPENAI_BASE_URL
pflow extract . --llm ollama:qwen2.5-coder                   # local model, OLLAMA_HOST
```

LLMs are non-deterministic, so nothing they say is used without a check:

| the LLM is asked | its answer is kept only if |
| --- | --- |
| which values a computed write can set (`this.status.set(next)`) | it cites a write the parser found (file and line) and uses values of the variable's type |
| which requirements a machine should satisfy (from names, comments, transitions) | the property parses; nuXmv then decides whether the code satisfies it |
| a patch for a finding, as exact search/replace edits | the edits apply, and re-running *every* check on the patched files removes the finding without adding a new warning; otherwise it is repaired against the RepairFeedback of the checks, up to `--llm-repair-attempts` patches in all (default 3), and shown as "not verified" if none passes; with `--verify-mutation`, also the tests kill the mutants of its lines |
| a summary of a pull request and how it compares with its description (`pflow review --summary`, opt-in) | nothing to verify, so it is never a finding: it is shown in its own section labelled as the LLM's and changes nothing of the check ([details](#summary-of-the-change-written-by-an-llm)) |

```sh
pflow extract . --llm anthropic:claude-sonnet-5 --llm-fixes 5 --llm-repair-attempts 4
```

The fix prompts also show up to two **exemplars** of the rule in the finding's language: verified
patches of earlier runs, those answered as fixed in reviews first, which `pflow calibrate-review`
writes to `.provenflow/exemplars.json` ([Calibrating the review](#calibrating-the-review-pflow-calibrate-review)).
They show the LLM what passed before; its own change is checked all the same.

**`--verify-mutation`** (`pflow extract --fix`, `pflow review --fix --fix-pr`) mutation-tests the
first five verified patches: mutants are seeded on the lines each patch writes, in a copy of the
project with the patch, and the project's tests run on each ([mutation testing](#tests-and-coverage)).
A patch stays verified only if the tests kill every mutant of its lines and those lines score no
lower than the lines it replaced; a patch whose lines no operator can change (a call added) has
nothing to measure and passes, and one whose tests cannot run does not. The score is kept with the
patch (`suggestedPatch.mutation`), and `--fix-pr` applies the best-tested patches first.

The patch check runs in memory, through file overrides passed to both front ends. Your working
tree is never modified. Answers are cached under `.provenflow/cache/` by the hash of the prompt,
so a run can be reproduced and a second run costs nothing.

## Outputs and CI

`pflow extract <dir> [-o out]` writes to `<dir>/.provenflow/extract/` by default:

| file | for |
| --- | --- |
| `report.md` | people: findings by category, with fixes and counterexample tables, patterns found, paradigm profile, dependencies, models |
| `report.json` | tools |
| `report.sarif` | GitHub code scanning: findings appear on the pull request. Each result has a stable fingerprint (rule, subject and file, no line), so an alert keeps its identity when lines move; rules have help text and a link to this guide |
| `report.codequality.json` | GitLab Code Quality (merge request widget) |
| `report.rdjson` | reviewdog: comments on GitHub, GitLab, Gerrit, Bitbucket or Gitea; verified changes as suggestions |
| `models/*.pflow` | the ProvenFlow editor: Open .pflow… to see, check and replay |
| `scenarios/*` | a vitest/pytest regression test per counterexample (or a skeleton to finish, see [Regression tests from counterexamples](#regression-tests-from-counterexamples)) |

The exit code is 5 when there are findings at or above `--fail-on`, beyond the baseline. That is
`error` by default; use `warning` for stricter gates, or `none`. report.md also has a **Code quality**
section: duplicated lines, complexity percentiles and hotspots, long functions, naming, dependencies,
coverage, and the naming conventions applied. This is the GitHub Actions step ProvenFlow uses on
itself:

```yaml
- run: npx pflow extract . --fail-on warning -o provenflow-report
- uses: github/codeql-action/upload-sarif@v3
  if: always()
  with: { sarif_file: provenflow-report/report.sarif, category: provenflow }
```

## Pull-request review

`pflow review` reviews a change rather than the whole project: it runs the analysis, then keeps
the findings on the lines changed since `--base` (`git diff`, plus files git does not know yet).
Reporting at the diff is what gets findings fixed.

```sh
pflow review . --base origin/main            # the findings on your changes, exit 5 on errors
pflow review . --base origin/main --files    # in the changed files, not only the changed lines
pflow review . --fix --github                # in GitHub Actions: post a pull-request review
```

With `--github` (in a `pull_request` run, with `GITHUB_TOKEN`) the findings become a review:
- one comment per finding on its line: the message, the fix, the counterexample, and whether it
  was confirmed on the code;
- a verified single-file change becomes a GitHub **suggestion**, applied with one click;
- one **summary** comment with the counts, the tools that ran and the proofs;
- the findings also appear as **annotations** on the Files tab and in the run's summary.

Later pushes do not repeat the review. Each comment carries a hidden marker with its finding
(rule, subject and file, so moved lines do not matter) and the ProvenFlow version that reported it:
- only findings not reported before get a new comment;
- a finding that is gone gets a reply "✓ No longer reported at `<commit>`" under its comment;
- the summary comment is edited in place, with the new, still-reported and fixed counts.

When a file has several findings of the same rule and subject, the second, third and later ones (in
line order) get `#2`, `#3`... in their marker. Each one is then counted and answered on its own:
when one of three goes, one comment gets the reply, and when all go, all three do. Comments that
earlier versions posted all carry the plain marker. They are numbered the same way, by their line,
so a pull request reviewed before this change gets no duplicate comments, and each of its comments
is still answered when its finding goes. The number
follows line order, so when the middle one goes, the reply may land under a different comment of
the three. The count stays right. Answers to a numbered comment count for the finding itself in
`pflow feedback` and in the suggested `ignore` entries.

`--state <dir>` keeps the run between pushes; the Action keeps it in the Actions cache, so a push
re-analyses only the files it changed.

### Summary of the change, written by an LLM

Opt-in: `pflow review --llm <provider:model> --summary` (or `"review": { "summary": true }` in
provenflow.config.json, or the Action's `summary: true` with its `llm` input). The LLM is asked for:
- what the change does, grouped by area (a module, a feature, tests, docs, build), in a few bullets;
- an intent check: whether the diff matches the pull request's title and description (and the
  issues it closes, "Fixes #12", read with the job's token), with the changes the description does
  not mention and the stated goals the diff does not touch. Outside a pull request, the commit
  messages since `--base` are the stated intent;
- which of the review's findings belong to which change, by the ids it was given: a finding it
  names that it was not given is dropped.

It goes in its own section of the summary comment, **Summary (written by an LLM; not a finding)**,
with the model's name and how much of the diff it saw. It never creates findings, never changes
which findings fail or the exit code, and is left out, with a note, when no LLM is configured, there
is no `--base`, or the call fails. Its text is put on one line per bullet, without HTML or
@-mentions.

What is sent, and nothing else: the diff since the base with 3 lines of context, cut at 40,000
characters (whole files in order, the last one cut; the prompt states the limit and how much was
sent); the list of every changed file; the title and description (4,000 characters), up to 3 linked
issues (2,000 characters each) or the commit messages; and a one-line summary of up to 40 findings
(rule, place, message). Never the repository. Files the config `exclude`s, and files that usually
hold secrets (`.env*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`, `id_ed25519*`, `.npmrc`,
`.pypirc`, `credentials*`, `secrets.*`), are named in the file list but their content is not sent.
In every other file, a hunk with a secret that [`hardcoded-secret`](#secrets-and-infrastructure-as-code)
recognises, on an added, a removed or a context line, is replaced by
`[hunk not sent: it holds a secret]`, and the secret is masked wherever else it appears in the
diff; the file list and the comment's footer say which files lost hunks. This holds in tests and
fixtures too, where the finding is only `info`. Files git does not know yet are not in the diff. The answer is cached in `.provenflow/cache` like
the other LLM answers, so a re-run of the same change costs nothing. `--llm` also turns on the
analysis' own LLM assistance (see [LLM assistance, verified](#llm-assistance-verified)).

### Answers to reviews: `pflow feedback`

A reply to a review comment is a verdict on its finding. `pflow feedback` reads the replies on the
pull requests of a repository and writes them to `provenflow-feedback.json`:

```sh
pflow feedback owner/repo                 # GITHUB_TOKEN, or the GitHub CLI's login
pflow feedback owner/repo --max 50 -o provenflow-feedback.json
```

Each answered finding gets a verdict from the first sentence of its first reply: `false-positive`
("Not a leak: ...", "False positive", "Reachable: ..."), `fixed` ("Fixed in abc1234", "Split
..."), `declined` ("Leaving this one ..."), `outdated` ("Already gone ...") or `unclear`. Check the
`unclear` ones and correct any verdict by hand: a later run adds new answers and keeps the ones
already in the file.

A 👎 on a review comment that nobody replied to is a `false-positive` answer too: the quickest way to
say a finding is wrong. A reply takes precedence over the reaction. Answer under each comment (or
react to it): a single comment answering the whole review is not tied to any finding, so it teaches
the reviews nothing.

Commit the file at the root of the code base. Reviews then use it:
- a finding answered as a false positive is not commented on again, on any pull request: it is
  listed in the summary with a link to the answer;
- a rule whose answered findings were real (fixed) less often than `review.minPrecision` (default
  50%, once it has `review.minAnswers` answers, default 5) goes to the summary instead of inline
  comments. Only answers to findings of the running minor version count (0.2.x for 0.2.1): a
  release that fixes a rule's false positives starts it again with a clean slate. Answers to
  comments written before 0.2.1 carry no version, so they never move a rule, but still keep their
  own finding out of inline comments;
- a rule whose real findings (fixed or set aside, `declined`) were fixed less often than
  `review.minFixed` (default 50%, after `review.minAnswers` of them) goes to the summary too: its
  findings are true but the team does not act on them in a review (a long numeric kernel, a
  parameter list that mirrors a reference implementation). Answers of the running minor version
  only, as for precision;
- `review.rules` places a rule whatever the answers say (`"inline"` or `"summary"`).

On the pull request itself, a finding answered as a false positive is listed in the summary with the
`ignore` entry that accepts it, the answer's first sentence as its `reason`, ready to paste into
provenflow.config.json.

### Calibrating the review: `pflow calibrate-review`

```sh
pflow feedback owner/repo                       # the answers, into provenflow-feedback.json
pflow extract .                                 # a report of the code as it is, in .provenflow/extract
pflow calibrate-review .                        # what they say, and the exemplars
pflow calibrate-review . --write                # the same, written into provenflow.config.json
pflow calibrate-review . --report .provenflow/extract --report ../old-run/report.json
```

It turns what the reviews learnt into config that stays, and into examples for the LLM:

- **Rules.** A table of every answered rule of the running minor version, with its precision
  (real of decided) and its fixed share (fixed of real). A rule below `review.minPrecision` or
  `review.minFixed` goes to `review.rules` as `summary`, as placeFindings would place it now; the
  config then keeps it there after a new release resets the answers. A rule the config sets
  `inline` is left alone.
- **Preconditions.** Each finding answered as a false positive (any version) that the current
  report still has gets an `ignore` entry for that rule, subject and file, with the answer's first
  sentence and the pull request as its reason: the rule stops applying there and keeps applying
  everywhere else. Entries already in `ignore` are not repeated.
- **Exemplars.** The verified patches of the reports (`--report`, a folder or a report.json;
  default `.provenflow/extract`, whose findings are also the current ones) become few-shot
  examples for the LLM's fixes, two per language and rule: those whose finding was answered as
  fixed first, then the shortest. They go to `.provenflow/exemplars.json`, which the fix prompts read.

Without `--write` it only writes the exemplars and prints the table and the counts. It needs
answers or a report; with neither it exits 2.

### The GitHub Action

```yaml
# .github/workflows/review.yml
name: ProvenFlow review
on: pull_request
permissions: { contents: read, pull-requests: write }
jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }          # the base of the pull request is needed for the diff
      # Pin a commit (the comment gives its version): a moving tag such as @v0 changes the analysis
      # between two pushes, so the same code can get a different review.
      - uses: belkassaby/provenflow@<commit-sha> # v0.x.y
        with:
          fail-on: error                  # the check fails on errors of the changed lines (warning, none)
```

| input | default | what |
| --- | --- | --- |
| `path` | `.` | the folder to analyse |
| `fail-on` | `error` | fail the check on findings at this level on the changed lines (`warning`, `info`, `none`) |
| `new-only` | `true` | analyse the base too, and count only the findings the pull request adds |
| `baseline` | the config's | the file of accepted findings |
| `coverage` | none | coverage reports written by an earlier step (one per line): changed lines no test runs are reported |
| `mutate` | `0` | mutation-test up to this many changed lines (needs the dependencies installed) |
| `check-run` | `false` | also post a check run named ProvenFlow with every finding as an annotation (`checks: write`) |
| `fix` | `true` | propose verified fixes, posted as suggestions |
| `fix-pr` | `false` | also open one pull request into the pull request's branch with every verified fix (needs `contents: write` and `pull-requests: write`; not for pull requests from forks) |
| `osv` | `false` | report known vulnerabilities and malicious packages among the locked dependency versions, from osv.dev (sends package names and versions, never code) |
| `files` | `false` | review the whole changed files, not only the changed lines |
| `semgrep` / `cbmc` / `infer` | `true` / `false` / `false` | install the analyser on the runner |
| `incremental` | `true` | keep each run in the Actions cache, and re-analyse only what a push changed |
| `llm`, `llm-fixes` | none, `5` | also ask an LLM for fixes (verified like the others), e.g. `anthropic:claude-sonnet-5` |
| `summary` | `false` | add the LLM's summary of the pull request and an intent check to the summary comment (needs `llm`); never a finding, never changes the result; sends the diff (cut at 40,000 characters), the title, description, linked issues and the findings' summaries ([what is sent](#summary-of-the-change-written-by-an-llm)) |
| `anthropic-api-key`, `openai-api-key`, `openai-base-url` | none | the LLM's key: pass a secret, `${{ secrets.ANTHROPIC_API_KEY }}` |
| `github-token` | the job's token | posts the review |

It installs only the three packages the review needs (not the editor). The built packages are cached
under a key of the Action's own sources, so later runs skip `npm ci` and the build. Every action it
uses is pinned to a commit, as organisations that enforce SHA pinning require.

Make the check **required** (repository settings → rules) to block merges on its findings. With a
merge queue, also run the gate on `merge_group` (`pflow extract . --fail-on error`, as this
repository's `ci.yml` does): a required check that never reports on the queue's commit fails the
merge.

Pull requests opened by the Copilot coding agent are like those from forks: their workflows wait
until someone with write access approves them. GitHub's own validation of agent pull requests runs
its own tools (CodeQL, the Advisory Database, secret scanning, Copilot review), so ProvenFlow joins
as a required check or a code-scanning tool.

**Pull requests from forks** get a read-only token, which cannot post. Their run writes the review
to a file instead (the `provenflow-review` artifact), and a second workflow, which runs in the base
repository on its own code (never the fork's), posts it after checking that it is for the same
pull request and head commit:

```yaml
# .github/workflows/review-post.yml
name: ProvenFlow review (post for forks)
on:
  workflow_run: { workflows: [ProvenFlow review], types: [completed] }
permissions: { pull-requests: write, actions: read }
jobs:
  post:
    if: github.event.workflow_run.event == 'pull_request' && github.event.workflow_run.head_repository.full_name != github.repository
    runs-on: ubuntu-latest
    steps:
      - uses: actions/download-artifact@v4
        with: { name: provenflow-review, run-id: '${{ github.event.workflow_run.id }}', github-token: '${{ github.token }}' }
      - uses: belkassaby/provenflow@<commit-sha> # v0.x.y, the same as the review
        with: { post-review-file: provenflow-review.json }
```

The review posts as `github-actions[bot]`. The analysis runs the pull request's code only where
your CI already does (the build check, and the replay of counterexamples), inside the runner.

## Gating what is new: baseline and new-only

A code base adopting ProvenFlow already has findings. Two mechanisms hold a change responsible only
for what it adds:

- **The baseline** (`provenflow-baseline.json`).
  - `pflow baseline .` writes the findings the code has today, keyed by rule, subject and file (no
    line numbers, so they survive edits) and counted.
  - `pflow extract` and `pflow review` then fail only on findings beyond it.
  - Entries that no longer occur are reported, and `pflow baseline --update` removes them; it never
    adds any, so the file can only shrink.
  - A finding with a measure (complexity, nesting) records it: raising an accepted function's
    complexity fails.
- **New-only review** (`pflow review --base <ref> --new-only`, on by default in the Action).
  - The base revision is analysed too, as overrides of the working tree, so dependencies are the
    same and only the change differs.
  - A finding on a changed line that the base already had is not counted: the summary says how
    many were left out.

```sh
pflow baseline .                         # accept today's findings; commit the file
pflow extract . --fail-on warning        # CI: fails on new findings only
pflow baseline . --update                # after fixing some: remove them from the baseline
```

**Lines written by coding agents** can be held to a stricter rule:
- **Which lines.** `pflow review` finds the commits since the base whose author or `Co-authored-by`
  trailer is a coding agent (Claude, Copilot, Codex, Cursor, Devin, Jules, Gemini, Aider...), or that
  carry a Git AI note (`refs/notes/ai`). `git blame` then gives the changed lines they wrote.
- **Agent Trace records** ([agent-trace.dev](https://agent-trace.dev/), RFC v0.1.0) attribute line
  ranges, rather than whole commits, to an AI. See [Agent Trace records](#agent-trace-records).
- **What applies to them.** Findings there fail at `agents.failOn` (default `warning`), and a change
  without a test change fails too (`agents.requireTests`, default true).
- **What the summary shows.** How many commits and lines were agent-written, and how many of
  those lines came from Agent Trace records.

The review summary also shows, per rule, how many findings were commented on the pull request and
how many were fixed afterwards. A rule whose comments are seldom acted on is noise to tune.

#### Agent Trace records

A record says which line ranges of which files a conversation with an AI wrote, at a revision
(`vcs.revision`). ProvenFlow reads the records from:
- `.agent-trace/` in the repository, or the files and folders listed in `agents.traces`: `*.json`
  files with one record or an array of records, and `*.jsonl` files with one record per line;
- git notes under `refs/notes/agent-trace` on the commits of the change, holding records as JSON or
  JSON Lines. A record without `vcs` is about the commit its note is on.

A changed line counts as agent-written when the trace of the commit that last touched it (from
`git blame`) has a range containing the line's number in that commit, as the spec describes. The
commit may be named by a full or abbreviated revision, and a file renamed since is found under its
old path. The stricter policy then applies to that line only, not to the rest of the commit.

The spec leaves some points open. ProvenFlow assumes:
- ranges are inclusive (`start_line` to `end_line`, 1-based);
- contributors `ai` and `mixed` (AI output a person edited) are agent-written, while `human` and
  `unknown` are not. A range's own `contributor` overrides its conversation's;
- a record in a file with no `vcs` is about the files as they are in the working tree;
- the `version` is not checked, because the spec's own example (`0.1.0`) fails its schema's pattern.

Malformed input does not stop the review. A line that is not JSON, a record without a `files`
array or whose `vcs.revision` is not a string, and a file entry, conversation or range of the wrong
shape (a `null` entry, `conversations` or `ranges` that is not an array, a contributor that is not
an object) are each skipped. The valid records and entries around them still count. The review's
notes say how many were skipped and where, such as
`.agent-trace/a.json: files[1].conversations[0]: not a conversation with a ranges array`.

Storage is up to each tool, so records written elsewhere need a step that copies them to
`.agent-trace/` or adds them as notes. `content_hash` is not used.

#### Deontic policies for agent-written code

`agents.deontic` states what the lines coding agents wrote must not do, or must come with, in the
forms of `.pflow` policies. `pflow review --base` checks them on every change with agent-written
lines (the Action included), whatever the baseline:

```json
"agents": {
  "deontic": [
    { "name": "locked_deps", "forbidden": "new-dependency", "unless": ["lockfile-changed", "osv-checked"] },
    { "forbidden": "unknown-state-write", "severity": "warning", "reason": "Parse the status into one of its values first." },
    { "forbidden": "facade-bypass" },
    { "obligated": "test-changed", "before": "dynamic-import" }
  ]
}
```

| event (on agent-written lines) | what it is |
| --- | --- |
| `unknown-state-write` | a state variable set to a computed value, a state the models cannot know |
| `new-dependency` | a dependency added to `package.json`, `requirements*.txt`, `pyproject.toml`, `Cargo.toml` or `go.mod` (compared with the base) |
| `facade-bypass` | an import that goes around another package's entry module (`facade-bypassed`) |
| `dynamic-import` | `import(name)` or `require(name)` with a computed name |

| condition (for the whole change) | holds when |
| --- | --- |
| `lockfile-changed` | a lockfile changed (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `poetry.lock`, `uv.lock`, `Cargo.lock`, `go.sum`…) |
| `osv-checked` | the run asked osv.dev (`--osv`, `advisories.osv`) and it reports nothing on the dependency |
| `test-changed` | a test file changed |

- `forbidden` an event, `unless` every condition holds: `FORBIDDEN e UNLESS c1 AND c2`.
- `obligated` a condition `before` an event: when the event occurs, the condition must hold for
  the change (`OBLIGATED c BEFORE e`). Without `before`, on every change with agent-written lines.
- A violation is an `agent-policy-violated` finding, at `severity` (default `error`, which fails
  the check), with the policy's `reason` as its fix and a short counterexample: the agent's
  change, the event and where it is, each condition that does not hold, the policy violated. It
  shows in the GitHub comment and the Azure DevOps thread, and as a code flow in SARIF.
- A policy that is not well formed (both or neither of `forbidden` and `obligated`, `unless`
  without `forbidden`, `before` without `obligated`, an unknown name) stops the review with an
  error, rather than letting changes through unchecked.

## Coding agents: MCP server, hooks, setup steps

The same checks can run inside a coding agent's loop, so that it fixes findings before the pull
request exists (recipes in `examples/ci/`):

- **MCP server** (`pflow mcp`, stdio). Configure it in `.mcp.json` or the agent's settings:
  `{ "mcpServers": { "provenflow": { "command": "pflow", "args": ["mcp"] } } }`. Its tools:
  - `project_conventions`: the layers and what each may import, naming per language, complexity and
    size limits, declared patterns. To read before writing code.
  - `find_existing_code`: the project's functions similar to a snippet the agent is about to write
    (copies with other names, and functions sharing most tokens). To reuse a helper instead of
    writing it again.
  - `review_changes`: the findings on the lines changed since a revision (default HEAD: the
    uncommitted work), with the RepairFeedback of those to fix.
  - `propose_fix`: the analysis's verified fix for one finding, as a diff; with `llm`
    (`anthropic:<model>`…), the LLM's fix, repaired against the checks' feedback up to `attempts`
    times (default 3). Only a re-run of the analysis, the model checks and the build verifies it;
    when none is verified, the RepairFeedback says why, for the agent to repair it itself.

  Both answer in text and, as MCP `structuredContent`, in JSON: `review_changes` gives
  `{ failing, findings: RepairFeedback[] }`, `propose_fix` gives
  `{ verified, by, attempts, diff, feedback: RepairFeedback[] }`. A RepairFeedback is:

  ```jsonc
  {
    "attempt": 2,                       // 0: the finding as reported; n: the n-th rejected change
    "finding": { "rule": "resource-leak", "subject": "Ticker interval this.timer", "file": "src/ticker.ts", "line": 7 },
    "outcome": "still-reported",        // reported | edit-mismatch | still-reported | regression | build-failed
    "summary": "The change leaves the finding: ...",
    "violations": [{
      "rule": "resource-leak", "message": "...", "file": "src/ticker.ts", "line": 7,
      "property": "never_leaked := !(state = leaked)",
      "mustNotReach": ["leaked"],         // or "mustHold": "<expression>"
      "counterexample": [{ "state": "idle" }, { "state": "held", "event": "start", "file": "src/ticker.ts", "line": 7 }, { "state": "leaked", "event": "start" }]
    }],
    "diagnostics": [{ "check": "type check", "command": "tsc --noEmit", "output": "..." }],  // a failing build or test
    "allowedNextEdits": {
      "files": ["src/ticker.ts"],
      "spans": [{ "file": "src/ticker.ts", "from": 1, "to": 37 }],
      "invariants": ["never_leaked := !(state = leaked)", "..."]  // the model's properties that hold now and must keep holding
    },
    "rejected": [{ "file": "src/ticker.ts", "search": "...", "replace": "..." }]  // the edits of the rejected change
  }
  ```
- **Claude Code hooks** (`examples/ci/claude-settings.json`).
  - `pflow hook post-edit` runs after each Edit/Write: the findings on the uncommitted lines of the
    file just written go back to Claude (exit code 2), with their RepairFeedback.
  - `pflow hook stop` keeps Claude working until the uncommitted changes have no error or warning.
  - Analysers and replays are skipped for speed, and the last run is kept in `.provenflow/state`, so
    each hook re-analyses only what changed.
- **Copilot coding agent** (`examples/ci/copilot-setup-steps.yml`): installs `pflow` in the agent's
  environment.
- **AGENTS.md** (`examples/ci/AGENTS.md`): the section that tells agents to use these.

## Other CI systems

- **GitLab:** `report.codequality.json` goes in `artifacts:reports:codequality` (the merge request
  widget) and `report.sarif` in `sast` (`examples/ci/gitlab-ci.yml`).
- **reviewdog** (GitHub, GitLab, Gerrit, Bitbucket, Gitea): `reviewdog -f=rdjson
  -filter-mode=added < report.rdjson` (`examples/ci/reviewdog.yml`).
- **Azure DevOps:** `pflow review --azure` (below).
- **Anything else:** the exit code (5 on new findings), `report.sarif` and `report.json`.

### Azure DevOps pull requests

`pflow review . --azure --new-only`, in an Azure Pipelines run that validates a pull request,
posts the review to the pull request in Azure Repos:
- a **status** `code-review/provenflow`: `succeeded`, or `failed` when a finding fails the check
  (`--fail-on`, and the stricter policy on agent-written lines), with the counts in its description
  and a link to the run. A branch policy (Status checks) can require it. It is posted on the
  pull request's **iteration** whose source commit the run analysed
  (`SYSTEM_PULLREQUEST_SOURCECOMMITID`), not on the pull request as a whole. A slow run for an
  older push therefore cannot stand for a newer one, and the policy can expire the status when the
  source branch changes ("Reset status whenever there are new changes"). When no iteration has that
  commit, no status is posted. When the review cannot be posted (a token without the permission,
  Azure DevOps unavailable), ProvenFlow tries to set the status to `error` and `pflow review` exits
  with 1, whatever the findings, so the build validation does not pass without its status.
- one **comment thread** per new finding, on its line of the changed file: the same text as the
  GitHub comments, with verified changes as plain code blocks (Azure Repos has no one-click
  suggestion). Threads Azure DevOps refuses are folded into the summary.
- one **summary thread**, edited in place on each run (closed, so it does not block a "comments
  resolved" policy).

Re-runs do not repeat themselves: each thread carries the same hidden marker as the GitHub
comments. A finding reported before gets no new thread. When it is gone, its thread gets a reply
"✓ No longer reported at `<commit>`" and the status *fixed*.

It reads the run's predefined variables: `SYSTEM_COLLECTIONURI`, `SYSTEM_TEAMPROJECT`,
`BUILD_REPOSITORY_ID`, `SYSTEM_PULLREQUEST_PULLREQUESTID`, `SYSTEM_PULLREQUEST_SOURCECOMMITID` and
`BUILD_BUILDID`. The base defaults to the target branch (`SYSTEM_PULLREQUEST_TARGETBRANCH`, as
`origin/<branch>`), so check out with `fetchDepth: 0`. The token is `System.AccessToken`, which a
step only gets when its `env` maps it:

```yaml
- checkout: self
  fetchDepth: 0
- script: node /tmp/provenflow/packages/server/out/cli.js review . --azure --new-only --fail-on error
  env:
    SYSTEM_ACCESSTOKEN: $(System.AccessToken)
```

The whole pipeline is in `examples/ci/azure-pipelines.yml`. The project's build service needs
**Contribute to pull requests** on the repository (Project settings > Repositories > Security).

## Releases and their provenance

A version tag (`v0.2.1`) runs `.github/workflows/release.yml`. It checks that the tag names the
version of every package, builds what a release ships, and attaches it to the GitHub release of the
tag:
- the npm packages, as `npm pack` writes them: `provenflow-language-<version>.tgz`,
  `provenflow-extract-<version>.tgz` and `provenflow-server-<version>.tgz` (the `pflow` CLI);
- the VS Code extension, `provenflow-vscode-<version>.vsix`;
- the JetBrains plugin, `provenflow-jetbrains-<version>.zip`;
- `SHA256SUMS.txt`, the SHA-256 checksum of each.

When the release does not exist yet, it is created with notes generated from the pull requests.
When it exists, only its files are added or replaced; its notes stay as they were written.

Every file, the checksums included, gets a **SLSA build provenance** attestation
(`actions/attest-build-provenance`). It is signed through Sigstore with the workflow's identity and
records the repository, the workflow, the tag and the commit it was built from. `desktop.yml` does
the same for the desktop installers it builds on the tag. To verify a file you downloaded:

```sh
gh attestation verify provenflow-vscode-0.2.1.vsix --repo belkassaby/provenflow
sha256sum -c SHA256SUMS.txt --ignore-missing      # or: shasum -a 256 -c SHA256SUMS.txt
```

`gh attestation verify` fails unless the file was built by a workflow of this repository. Add
`--signer-workflow belkassaby/provenflow/.github/workflows/release.yml` to also require the release
workflow.

The npm packages are marked `"private": true`, so they are attached to the release and not
published. The `npm` job publishes each package that is no longer private with
`npm publish --provenance`, and only when the repository has an `NPM_TOKEN` secret. The VS Code
extension and the JetBrains plugin are published to their marketplaces by the same workflow (see
[docs/vscode.md](vscode.md#publishing) and [docs/jetbrains.md](jetbrains.md#publishing)).

## Trends over time: pflow trends

Each `pflow extract`, and each analysis in the editor, adds a line of measures to the code base's
history (`.provenflow/history.jsonl`, or the config's `"history": "path"`; `false` or `--no-history`
keeps none): the date and commit, errors, warnings and notes, findings per category, duplicated
code, complexity, false properties, coverage and, from the git history, the hotspots only one author
changed, the files mostly by authors who left and the coupled files across parts. report.md shows how
they moved in a **Trends**
section, and so does:

```sh
pflow trends                          # this code base
pflow trends --backfill 12            # first measure 12 older commits, spread over the last year
pflow trends ../app ../lib            # several code bases
pflow trends --projects               # this one and the owner's other projects (as pflow c4 finds them)
```

Each measure shows its first and latest value, the change, and a sparkline of every run. A commit
measured twice keeps its latest measure. `--backfill` analyses the older versions from git without
checking them out (no analysers, no replay), so it changes nothing in the working tree. `.provenflow/`
is gitignored: in CI, keep the history in the cache or point `history` at a committed file.

### A dashboard: `pflow trends --html`

```sh
pflow trends --html dashboard.html                       # this code base
pflow trends --projects --html site/index.html --report-url '{project}/report.md'
```

`--html <file>` writes the trends as one self-contained static page instead of Markdown:

- a chart of each measure over the runs (errors, warnings, duplicated code, complexity, false
  properties, coverage, single-author hotspots, files of authors who left, coupled files across
  parts, code lines), with the values in a table under each chart and on hover over each point;
- with several code bases (`--projects`, or several folders), their latest measures side by side,
  each with a sparkline;
- the latest analysis of each code base, from its `.provenflow/extract/report.json`: findings, the
  top hotspots, the hotspots only one author changed, the files of authors who left and the coupled
  files across parts;
- a link to each report: `--report-url` (`{project}` is replaced by the code base's folder name), or
  else the path of its `.provenflow/extract/report.md` from the page.

The page has no script, font or external resource (its Content-Security-Policy forbids them), so it
works offline and can be published as is. The charts are inline SVG, it follows the system's light
or dark mode, and every name in it is escaped. `examples/ci/pages-dashboard.yml` is a workflow that
analyses the default branch, keeps the history in the Actions cache (backfilling 12 commits on the
first run) and publishes the dashboard with the latest report to GitHub Pages. The report names
authors as git does: for a public page, set `"hotspots": { "ownership": { "anonymous": true } }`.

## Every verified fix as one pull request: pflow fix-pr

```sh
pflow fix-pr . --dry-run            # the commit it would push, and its description
pflow fix-pr .                      # push it to provenflow/fixes-<branch> and open the pull request
pflow review . --base origin/main --fix --fix-pr --github
```

The verified fixes of a run (`--fix`, and with `--llm` the LLM's) are applied one on top of the
other. A fix whose text another fix already changed is left out and named in the description. The
result is committed with git's plumbing on a separate index, so the working tree and the index stay
as they are. The commit is pushed to its own branch, and a pull request is opened, or the open one
updated, when `GITHUB_TOKEN` and `GITHUB_REPOSITORY` are set. Otherwise the branch is pushed and you
open the pull request.

On a pull request (in GitHub Actions), the fixes are made on top of the pull request's head commit,
not the merge commit the checkout made, and proposed to its branch (`provenflow/fixes-pr-<n>` into
it). A pull request from a fork cannot receive pushes: its fixes stay suggestions in the review.

## Comparing two versions: pflow compare

```sh
pflow compare . --base origin/main -o quality.md     # the working tree against a revision
pflow compare after/ --before before/ -o quality.md   # two folders
```

Both versions are analysed with the same config, so only the code differs. The report gives:
- the measures side by side (duplicated lines and clones, similar functions, Cognitive Complexity
  mean, 90th percentile and highest, functions over the limit, nesting, length, parameters, naming,
  dependencies, coverage, findings by severity), marked better or worse;
- the findings by rule;
- the findings fixed and introduced;
- the functions whose complexity changed.

Analysers are off unless `--analyzers`; `--json` gives the data. [ProvenFlow's own before and
after](quality-before-after.md) was made with it.

## pflow init: a config from the code

`pflow init .` proposes a `provenflow.config.json` from the code as it is, with the evidence for
each entry:
- **Per language:** the coding standards ([coding-standards.md](coding-standards.md)), adjusted
  where the project consistently names things otherwise.
- **Layers:** from the current import graph, with the dependencies they have today and the style
  each follows.
- **Patterns:** those recognised from types and language constructs (not from names).
- **Coverage:** reports found in the usual places.
- **Baseline and agent policy:** set to their defaults.

An existing config keeps its layers, patterns, machines, ignores and limits; `--force` writes over
it, `-o` writes elsewhere.

`pflow init . --instructions --llm anthropic:<model>` also reads the instruction files coding agents
use:
- `AGENTS.md`, `CLAUDE.md`, `REVIEW.md`, `GEMINI.md`;
- `.github/copilot-instructions.md` and `.github/instructions/*.instructions.md`;
- Cursor and Claude rules, Bugbot rules.

The LLM turns the statements that can be checked ("UI code never imports the database layer",
"functions under 40 lines") into config entries. An entry is kept only if it quotes the file and
validates against the config schema; `ignore` entries are never accepted from it. With `--base
<ref>` the files are read from that revision, so a pull request cannot change the rules it is
checked against.

## ProvenFlow checked by ProvenFlow

ProvenFlow's own `provenflow.config.json` declares:
- its layers, and what each may import: `language` imports nothing; `extract` imports
  `language`; `server` imports `language` and `extract`; `app` imports `language`;
- their styles: functional for `language`, `extract` and `server`, object-oriented for the
  Angular `app`;
- the singletons it relies on;
- the two packages used as facades.

The first run on the repository found these, and the code was changed accordingly:

| finding | change |
| --- | --- |
| `stale-write-after-await` in `App.check`: after a slow check it switched to the Console tab even if the user had moved on | only switch if the user is still on the results (`packages/app/src/app/app.ts`) |
| `non-exhaustive-dispatch` in `astToModel`: three element kinds fell through the `switch` silently | explicit cases for them and an exhaustive `never` default (`packages/language/src/ast-to-model.ts`) |
| `god-class` `DiagramStore` (31 methods) | simulation moved into pure functions (`packages/app/src/app/simulation.ts`) |
| `god-class` `Extractor` (39 methods, 927 lines), in the extractor itself | split by responsibility: templates, resources, code shape and context modules |
| `fp-mutates-argument` in `mergeFacts` and the LLM steps (layer declared functional) | they return new values instead of changing their arguments |

Some findings were decided instead of changed. They are recorded in `ignore` with a reason:
- the memoised Langium services in `parse.ts`;
- the runtime monitor class, which is stateful by nature;
- CodeMirror's `token()` contract.

Other findings showed where the extractor was imprecise, and led to these improvements:
- reading Angular templates;
- taking parameter values from call sites;
- treating only public methods as lifecycle events;
- no longer treating plain data "kinds" as state machines.

CI now runs `pflow extract . --fail-on warning`, so a change that breaks one of these properties
fails the build.

The second run, with the code-quality checks, found the one copied block in the code base: the same
41 lines in the extractor and in the editor, which the layer rules let neither import from the other.
It moved to `language`, which both may import. It also found the functions with the highest Cognitive
Complexity: the server's `createApp` and the CLI's `main` (189 each), the front ends' declaration
collectors (96 and 101), and the Markdown report (92). They were split by responsibility. The
measures before and after are in [quality-before-after.md](quality-before-after.md); the rest is
accepted in `provenflow-baseline.json`, and only new findings fail.

## Limits as a CI gate

What a team adopting ProvenFlow in CI should know:
- **nuXmv's licence.** nuXmv is free for non-commercial and academic use only, and the Action does
  not install it. Without it, an explicit-state checker decides the standard properties
  (reachability, settling, leaks, layer cycles); properties written in the config or suggested by an
  LLM are then reported as not checked.
- **Abstractions.** The models are abstractions of the code ([soundness](#what-the-results-mean-soundness)).
  Complexity in the tree-sitter languages is computed from node-type names, so a construct a grammar
  names differently can be missed.
- **Duplication** finds copies with other names (Type-1 and Type-2) and functions sharing most
  tokens (Type-3). It does not find code that does the same thing written differently (Type-4).
- **Coverage** is read from reports; ProvenFlow does not run the tests to produce them. Mutation
  testing runs the project's tests once per mutant, so it is opt-in.
- **Agent attribution** relies on commit trailers, Git AI notes and Agent Trace records; an agent
  that commits under a person's name, without a trailer or a record, is not recognised.

The research behind these choices is in [ai-code-guardrails.md](ai-code-guardrails.md).
