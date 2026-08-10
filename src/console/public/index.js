// OC-04 — the run panel. `POST /api/run` streams over Server-Sent Events, but
// it needs a JSON body, and the browser's native `EventSource` cannot send
// one (GET only) — so this is a small hand-rolled SSE-over-`fetch` reader
// instead of `new EventSource(...)`. No bundler, no dependency: plain script,
// same as the rest of `src/console/public/`.

// Command -> which field group to show. Kept in sync with the server-side
// typed argument builders in `src/console/runner.ts` by hand; there is no
// build step here to share a single source of truth across languages.
var COMMAND_FIELDS = {
  pipeline: 'adapter',
  demo: 'adapter',
  'demo:mini': 'adapter',
  eval: 'eval',
  explain: 'docid',
  reset: 'reset',
};

var FIELD_TEMPLATES = {
  adapter:
    '<label class="lbl" for="f-adapter">Adapter (optional)</label>' +
    '<input id="f-adapter" type="text" placeholder="ollama" pattern="[A-Za-z0-9._-]{1,64}">',
  eval:
    '<label class="checkline"><input id="f-sweep" type="checkbox">' +
    '<span>Sweep &mdash; the threshold trade-off table</span></label>' +
    '<p class="note">Split is fixed to <code>dev</code>. The test split is not reachable from this console.</p>',
  docid:
    '<label class="lbl" for="f-docid">Doc id</label>' +
    '<input id="f-docid" type="text" placeholder="syn-1-000">',
  reset:
    '<p class="warn">Deletes $DATA_DIR. golden/ and prompts/ are never touched.</p>' +
    '<label class="lbl" for="f-yes">Type --yes to confirm</label>' +
    '<input id="f-yes" type="text" placeholder="--yes">',
};

var DOC_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

var commandSelect = document.getElementById('command');
var fieldsHost = document.getElementById('fields');
var runBtn = document.getElementById('run-btn');
var cancelBtn = document.getElementById('cancel-btn');
var statusEl = document.getElementById('status');
var logEl = document.getElementById('log');
var running = false;

// OC-10 — the corpus panel names which commands it is currently blocking, in
// `blockedCommands` on its own `GET /api/corpus` response; `loadCorpus()`
// below (re)assigns this array once that response lands. Declared here,
// initialised empty, so `updateRunEnabled()` — called during the very first
// synchronous `renderFields()` below, long before that fetch resolves — has
// something safe to read instead of crashing on `undefined`. This client
// holds zero policy of its own: it only ever disables exactly what the
// server just named.
var runBlockedNote = document.getElementById('run-blocked-note');
var corpusBlockedCommands = [];

function renderFields() {
  var kind = COMMAND_FIELDS[commandSelect.value];
  fieldsHost.innerHTML = kind ? FIELD_TEMPLATES[kind] : '<p class="note">No arguments.</p>';

  var docField = document.getElementById('f-docid');
  if (docField) docField.addEventListener('input', updateRunEnabled);
  var yesField = document.getElementById('f-yes');
  if (yesField) yesField.addEventListener('input', updateRunEnabled);

  updateRunEnabled();
}

function updateRunEnabled() {
  var options = commandSelect.querySelectorAll('option');
  for (var i = 0; i < options.length; i++) {
    options[i].disabled = corpusBlockedCommands.indexOf(options[i].value) !== -1;
  }

  var kind = COMMAND_FIELDS[commandSelect.value];
  var ready = true;
  if (kind === 'docid') {
    var docField = document.getElementById('f-docid');
    ready = !!docField && DOC_ID_PATTERN.test(docField.value);
  } else if (kind === 'reset') {
    var yesField = document.getElementById('f-yes');
    ready = !!yesField && yesField.value === '--yes';
  }

  var blocked = corpusBlockedCommands.indexOf(commandSelect.value) !== -1;
  runBtn.disabled = running || !ready || blocked;
  runBlockedNote.hidden = !blocked;
  if (blocked) {
    runBlockedNote.textContent =
      commandSelect.value +
      ' is disabled here for the same reason Regenerate corpus is disabled in the corpus panel ' +
      'above — see the reason shown there before forcing anything.';
  }
}

function bodyForSelectedCommand() {
  var command = commandSelect.value;
  var kind = COMMAND_FIELDS[command];
  var body = { command: command };

  if (kind === 'adapter') {
    var adapterField = document.getElementById('f-adapter');
    var adapter = adapterField ? adapterField.value.trim() : '';
    if (adapter) body.adapter = adapter;
  } else if (kind === 'eval') {
    var sweepField = document.getElementById('f-sweep');
    body.split = 'dev';
    body.sweep = !!sweepField && sweepField.checked;
  } else if (kind === 'docid') {
    var docField = document.getElementById('f-docid');
    body.docId = docField ? docField.value.trim() : '';
  } else if (kind === 'reset') {
    var yesField = document.getElementById('f-yes');
    body.yes = !!yesField && yesField.value === '--yes';
  }
  return body;
}

function appendLine(stream, text) {
  var line = document.createElement('div');
  line.className = 'logline ' + stream;
  line.textContent = text;
  logEl.appendChild(line);
  logEl.scrollTop = logEl.scrollHeight;
}

function setStatus(text, kind) {
  statusEl.textContent = text;
  statusEl.className = 'tag' + (kind ? ' ' + kind : '');
}

// Parses one `event: <type>\ndata: <json>` block (the bytes between two
// `\n\n` separators). Returns null for comment-only pings (`: connected`).
function parseSseChunk(chunk) {
  var type = 'message';
  var dataLines = [];
  var rawLines = chunk.split('\n');
  for (var i = 0; i < rawLines.length; i++) {
    var rawLine = rawLines[i];
    if (rawLine.indexOf('event:') === 0) type = rawLine.slice(6).trim();
    else if (rawLine.indexOf('data:') === 0) dataLines.push(rawLine.slice(5).trim());
  }
  if (dataLines.length === 0) return null;
  var raw = dataLines.join('\n');
  var data = raw;
  try {
    data = JSON.parse(raw);
  } catch {
    // Leave as the raw string — still useful to show.
  }
  return { type: type, data: data };
}

function handleEvent(event) {
  if (event.type === 'stdout' || event.type === 'stderr') {
    appendLine(event.type, typeof event.data === 'string' ? event.data : String(event.data));
    return;
  }
  if (event.type === 'exit') {
    var result = event.data || {};
    if (result.cancelled) setStatus('cancelled', 'review');
    else if (result.code === 0) setStatus('exit 0', 'auto');
    else setStatus('exit ' + result.code, 'review');
    return;
  }
  if (event.type === 'error') {
    setStatus('error: ' + event.data, 'review');
  }
}

function setRunning(next) {
  running = next;
  cancelBtn.disabled = !next;
  updateRunEnabled();
}

// Shared SSE-over-fetch pump for `POST /api/run`. Third consumer is the
// corpus panel below (OC-10); this command panel and OC-03's probe panel
// were the first two hand-rolled copies of the same fetch/read/parse loop —
// extracted here per the third-consumer rule, and both refactored onto it in
// the same commit. `parseSseChunk` above stays the one shared framing parser.
function streamRun(body, handlers) {
  fetch('/api/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
    .then(function (response) {
      if (!response.ok) {
        return response
          .json()
          .catch(function () {
            return {};
          })
          .then(function (problem) {
            handlers.onHttpError(response.status, problem.error || response.statusText, problem);
          });
      }

      var reader = response.body.getReader();
      var decoder = new TextDecoder();
      var buffer = '';

      function pump() {
        return reader.read().then(function (step) {
          if (step.done) {
            handlers.onDone();
            return;
          }
          buffer += decoder.decode(step.value, { stream: true });
          var sep = buffer.indexOf('\n\n');
          while (sep !== -1) {
            var raw = buffer.slice(0, sep);
            buffer = buffer.slice(sep + 2);
            var event = parseSseChunk(raw);
            if (event) handlers.onEvent(event);
            sep = buffer.indexOf('\n\n');
          }
          return pump();
        });
      }
      return pump();
    })
    .catch(function (error) {
      handlers.onNetworkError(error);
    });
}

function runCommand() {
  logEl.innerHTML = '';
  setRunning(true);
  setStatus('running: ' + commandSelect.value, 'running');

  streamRun(bodyForSelectedCommand(), {
    onEvent: handleEvent,
    onDone: function () {
      setRunning(false);
    },
    onHttpError: function (status, message) {
      setStatus(status + ': ' + message, 'review');
      setRunning(false);
    },
    onNetworkError: function (error) {
      setStatus('request failed: ' + error.message, 'review');
      setRunning(false);
    },
  });
}

function cancelCommand() {
  fetch('/api/run', { method: 'DELETE' }).catch(function (error) {
    console.error('cancel failed', error);
  });
}

commandSelect.addEventListener('change', renderFields);
runBtn.addEventListener('click', runCommand);
cancelBtn.addEventListener('click', cancelCommand);

renderFields();

// OC-06 — the metrics view. `GET /api/eval/latest` is the only data source;
// this script assigns fetched text into the fixed slots already in
// index.html and only ever toggles `hidden` — it never reorders elements, so
// the banner's position ahead of the table is fixed by that markup, not by
// anything below.

var metricsBanner = document.getElementById('metrics-banner');
var metricsLoading = document.getElementById('metrics-loading');
var metricsEmpty = document.getElementById('metrics-empty');
var metricsEmptyMessage = document.getElementById('metrics-empty-message');
var metricsEmptyHint = document.getElementById('metrics-empty-hint');
var metricsCounts = document.getElementById('metrics-counts');
var metricsTable = document.getElementById('metrics-table');
var metricsTbody = document.getElementById('metrics-tbody');
var metricsRules = document.getElementById('metrics-rules');
var metricsRulesList = document.getElementById('metrics-rules-list');
var metricsNote = document.getElementById('metrics-note');

function showMetricsEmpty(message, showHint) {
  metricsEmptyMessage.textContent = message;
  metricsEmptyHint.hidden = !showHint;
  metricsEmpty.hidden = false;
  metricsCounts.hidden = true;
  metricsTable.hidden = true;
  metricsRules.hidden = true;
  metricsNote.hidden = true;
}

function renderCountsLine(counts) {
  var text =
    counts.documents +
    ' documents in the dev split — ' +
    counts.auto +
    ' auto, ' +
    counts.needs_review +
    ' needs_review';
  if (counts.unprocessed > 0) {
    text += ' — ' + counts.unprocessed + ' unprocessed';
  }
  metricsCounts.textContent = text;
  metricsCounts.className = counts.unprocessed > 0 ? 'warn' : 'note';
  metricsCounts.hidden = false;
}

function renderFieldRows(fields) {
  metricsTbody.innerHTML = '';
  fields.forEach(function (row) {
    var tr = document.createElement('tr');
    var nameCell = document.createElement('td');
    nameCell.className = 'name';
    nameCell.textContent = row.field;
    tr.appendChild(nameCell);
    [row.precision.toFixed(3), row.recall.toFixed(3), String(row.n)].forEach(function (value) {
      var td = document.createElement('td');
      td.className = 'num';
      td.textContent = value;
      tr.appendChild(td);
    });
    metricsTbody.appendChild(tr);
  });
  metricsTable.hidden = false;
}

function renderRules(rules) {
  metricsRulesList.innerHTML = '';
  rules.forEach(function (entry) {
    var li = document.createElement('li');
    li.textContent = entry.field + ': ' + entry.rule;
    metricsRulesList.appendChild(li);
  });
  metricsRules.hidden = false;
}

function loadMetrics() {
  fetch('/api/eval/latest?split=dev')
    .then(function (response) {
      return response.json().then(function (body) {
        return { status: response.status, body: body };
      });
    })
    .then(function (result) {
      metricsLoading.hidden = true;
      var body = result.body || {};
      metricsBanner.textContent = body.banner || '';

      if (result.status === 404) {
        showMetricsEmpty(body.error || 'no eval run recorded yet.', true);
        return;
      }
      if (result.status !== 200) {
        showMetricsEmpty(body.error || 'error ' + result.status, false);
        return;
      }

      metricsEmpty.hidden = true;
      renderCountsLine(body.run.counts);
      renderFieldRows(body.run.fields);
      renderRules(body.matchRules);
      metricsNote.textContent = 'run record: ' + body.file + ' (' + body.run.ran_at + ')';
      metricsNote.hidden = false;
    })
    .catch(function (error) {
      metricsLoading.hidden = true;
      showMetricsEmpty('failed to load metrics: ' + error.message, false);
    });
}

loadMetrics();

// OC-07 — the threshold sweep view. `GET /api/eval/sweep` is the only data
// source. The slider is index-based into the five-row array the server
// returns (itself `sweep()`, the exact function `pnpm eval --sweep` prints),
// so a selected position always resolves to `rows[index]` directly — there
// is no value-to-threshold comparison in this file for an off-by-one to hide
// in.

var sweepBanner = document.getElementById('sweep-banner');
var sweepLoading = document.getElementById('sweep-loading');
var sweepBody = document.getElementById('sweep-body');
var sweepSlider = document.getElementById('t');
var sweepTval = document.getElementById('tval');
var sweepCov = document.getElementById('cov');
var sweepPrec = document.getElementById('prec');
var sweepBad = document.getElementById('bad');
var sweepBadStat = document.getElementById('bad-stat');
var sweepBarAuto = document.getElementById('barauto');
var sweepBarRev = document.getElementById('barrev');
var sweepTbody = document.getElementById('sweep-tbody');
var sweepRows = [];

// `SweepRow.precision` is `null` exactly when the gate admitted nothing at
// that threshold — undefined, not zero. Mirrors `formatSweepPrecision` in
// `src/console/sweep-view.ts` and `printSweep`'s own CLI rendering; there is
// no bundler here to share one implementation with the browser.
function formatSweepPrecision(precision) {
  return precision === null ? '—' : precision.toFixed(3);
}

function renderSweepRow(row) {
  var pct = row.documents === 0 ? 0 : Math.round((row.autoCount / row.documents) * 100);
  var reviewCount = row.documents - row.autoCount;

  sweepTval.textContent = row.threshold.toFixed(2);
  sweepCov.textContent = row.autoCount + ' of ' + row.documents + ' · ' + pct + '%';
  sweepPrec.textContent = formatSweepPrecision(row.precision);
  sweepBad.textContent = String(row.wrongDeadlines);
  sweepBadStat.classList.toggle('nonzero', row.wrongDeadlines > 0);

  sweepBarAuto.style.width = pct + '%';
  sweepBarRev.style.width = 100 - pct + '%';
  sweepBarAuto.textContent = row.autoCount > 0 ? 'auto · ' + row.autoCount : '';
  sweepBarRev.textContent = reviewCount > 0 ? 'review · ' + reviewCount : '';
}

function renderSweepTable(rows) {
  sweepTbody.innerHTML = '';
  rows.forEach(function (row) {
    var tr = document.createElement('tr');

    var thresholdCell = document.createElement('td');
    thresholdCell.textContent = row.threshold.toFixed(2);
    tr.appendChild(thresholdCell);

    var covCell = document.createElement('td');
    covCell.className = 'num';
    covCell.textContent = row.coverage.toFixed(3);
    tr.appendChild(covCell);

    var precCell = document.createElement('td');
    precCell.className = 'num';
    precCell.textContent = formatSweepPrecision(row.precision);
    tr.appendChild(precCell);

    var badCell = document.createElement('td');
    badCell.className = row.wrongDeadlines > 0 ? 'num nonzero' : 'num';
    badCell.textContent = String(row.wrongDeadlines);
    tr.appendChild(badCell);

    sweepTbody.appendChild(tr);
  });
}

function renderSweepSlider() {
  var row = sweepRows[+sweepSlider.value];
  if (row) renderSweepRow(row);
}

sweepSlider.addEventListener('input', renderSweepSlider);

function loadSweep() {
  fetch('/api/eval/sweep?split=dev')
    .then(function (response) {
      return response.json().then(function (body) {
        return { status: response.status, body: body };
      });
    })
    .then(function (result) {
      sweepLoading.hidden = true;
      var body = result.body || {};
      sweepBanner.textContent = body.banner || '';

      if (result.status !== 200) {
        sweepBody.hidden = true;
        return;
      }

      sweepRows = body.rows || [];
      sweepSlider.max = String(Math.max(0, sweepRows.length - 1));
      renderSweepTable(sweepRows);
      renderSweepSlider();
      sweepBody.hidden = false;
    })
    .catch(function (error) {
      sweepLoading.hidden = true;
      sweepBody.hidden = true;
      sweepBanner.textContent = 'failed to load sweep: ' + error.message;
    });
}

loadSweep();

// OC-03 — backend status and probe panel. `GET /api/backends` is the only
// data source. The "unmeasured" warning is static markup in index.html
// (issue 03's own required wording, never paraphrased here) — this script
// only ever toggles its `hidden` attribute, the same discipline the metrics
// banner uses for DOM ordering.

var backendsWarning = document.getElementById('backends-warning');
var backendsLoading = document.getElementById('backends-loading');
var backendsBody = document.getElementById('backends-body');
var ocrSummary = document.getElementById('ocr-summary');
var llmSummary = document.getElementById('llm-summary');
var llmEndpoint = document.getElementById('llm-endpoint');
var llmContext = document.getElementById('llm-context');
var probeBtn = document.getElementById('probe-btn');
var probeStatus = document.getElementById('probe-status');
var probeOutput = document.getElementById('probe-output');

// A rule of thumb, not a measurement: the raw token count alone does not
// tell an operator whether their documents fit (issue 03 acceptance
// criterion 3). Rounded to the nearest 500 so the "≈" reads honestly.
function contextWindowNote(tokens) {
  var chars = Math.round((tokens * 3.7) / 500) * 500;
  var pages = Math.max(1, Math.round(chars / 3000));
  return (
    '≈' + chars.toLocaleString('en-US') + ' characters, about ' + pages + (pages === 1 ? ' page' : ' pages')
  );
}

function renderOcr(ocr) {
  ocrSummary.textContent = 'adapter: ' + ocr.adapter;
}

function renderLlm(llm) {
  if (llm.requested === 'fixture') {
    llmSummary.textContent = 'fixture — explicitly configured, no live backend to probe';
  } else if (llm.reachable) {
    llmSummary.textContent = llm.requested + ' — live' + (llm.model ? ', holding ' + llm.model : '');
  } else {
    llmSummary.textContent = llm.requested + ' — unreachable, using FixtureAdapter';
  }

  if (llm.baseUrl) {
    llmEndpoint.textContent =
      'base URL: ' + llm.baseUrl + (llm.discoveredVia ? ' (via ' + llm.discoveredVia + ')' : '');
    llmEndpoint.hidden = false;
  } else {
    llmEndpoint.hidden = true;
  }

  if (typeof llm.contextTokens === 'number') {
    llmContext.textContent = llm.contextTokens + ' tokens — ' + contextWindowNote(llm.contextTokens);
    llmContext.hidden = false;
  } else {
    llmContext.hidden = true;
  }
}

function loadBackends() {
  fetch('/api/backends')
    .then(function (response) {
      return response.json().then(function (body) {
        return { status: response.status, body: body };
      });
    })
    .then(function (result) {
      backendsLoading.hidden = true;
      if (result.status !== 200) {
        backendsBody.hidden = true;
        return;
      }
      renderOcr(result.body.ocr);
      renderLlm(result.body.llm);
      // The exact "unmeasured" sentence comes from the API (issue 03's own
      // wording) — this script never retypes it, only assigns and toggles it,
      // the same discipline the metrics banner uses.
      backendsWarning.textContent = result.body.warning || '';
      backendsWarning.hidden = !result.body.warning;
      backendsBody.hidden = false;
    })
    .catch(function (error) {
      backendsLoading.hidden = true;
      backendsBody.hidden = false;
      llmSummary.textContent = 'failed to load backend status: ' + error.message;
    });
}

// OC-08 — the review queue view (closes backlog item A2). `GET /api/queue` is the
// only data source, and it is a real `<table>` with `<th>` headers rather
// than the CLI's space-aligned columns: no bare, unlabelled confidence
// number (redundant with the named lowest signal — document_confidence is
// always its value, run-1 decision 4), and the gate reason is rendered in
// full — the browser has no 180-column terminal to truncate for.

var queueBanner = document.getElementById('queue-banner');
var queueLoading = document.getElementById('queue-loading');
var queueSummary = document.getElementById('queue-summary');
var queueEmpty = document.getElementById('queue-empty');
var queueTable = document.getElementById('queue-table');
var queueTbody = document.getElementById('queue-tbody');

function renderQueueRows(entries) {
  queueTbody.innerHTML = '';
  entries.forEach(function (entry) {
    var tr = document.createElement('tr');

    var docCell = document.createElement('td');
    var link = document.createElement('a');
    link.href = '/document/' + encodeURIComponent(entry.docId);
    link.textContent = entry.docId;
    docCell.appendChild(link);

    var tierCell = document.createElement('td');
    tierCell.textContent = entry.tier;

    var signalCell = document.createElement('td');
    signalCell.textContent = entry.signals.join(' + ') + ': ' + entry.signalValue.toFixed(2);

    var reasonCell = document.createElement('td');
    reasonCell.className = 'name';
    reasonCell.textContent = entry.reason;

    tr.appendChild(docCell);
    tr.appendChild(tierCell);
    tr.appendChild(signalCell);
    tr.appendChild(reasonCell);
    queueTbody.appendChild(tr);
  });
  queueTable.hidden = false;
}

function loadQueue() {
  fetch('/api/queue')
    .then(function (response) {
      return response.json().then(function (body) {
        return { status: response.status, body: body };
      });
    })
    .then(function (result) {
      queueLoading.hidden = true;
      var body = result.body || {};
      queueBanner.textContent = body.banner || '';

      if (result.status !== 200) {
        queueSummary.hidden = true;
        queueTable.hidden = true;
        queueEmpty.textContent = body.error || 'error ' + result.status;
        queueEmpty.hidden = false;
        return;
      }

      queueSummary.textContent = body.summary;
      queueSummary.hidden = false;

      if (body.emptyNote) {
        queueTable.hidden = true;
        queueEmpty.textContent = body.emptyNote;
        queueEmpty.hidden = false;
      } else {
        queueEmpty.hidden = true;
        renderQueueRows(body.entries);
      }
    })
    .catch(function (error) {
      queueLoading.hidden = true;
      queueSummary.hidden = true;
      queueTable.hidden = true;
      queueEmpty.textContent = 'failed to load queue: ' + error.message;
      queueEmpty.hidden = false;
    });
}

loadQueue();

function handleProbeEvent(event, lines) {
  if (event.type === 'stdout') {
    lines.push(typeof event.data === 'string' ? event.data : String(event.data));
    return;
  }
  if (event.type === 'stderr') {
    probeStatus.textContent = String(event.data);
    probeStatus.className = 'tag review';
    return;
  }
  if (event.type === 'exit') {
    var result = event.data || {};
    probeStatus.textContent = result.code === 0 ? 'exit 0' : 'exit ' + result.code;
    probeStatus.className = 'tag ' + (result.code === 0 ? 'auto' : 'review');
    probeOutput.textContent = lines.join('\n');
    probeOutput.hidden = lines.length === 0;
    return;
  }
  if (event.type === 'error') {
    probeStatus.textContent = 'error: ' + event.data;
    probeStatus.className = 'tag review';
  }
}

// Same `POST /api/run` round trip as the "Run a command" panel, fixed to
// `llm:probe` and rendered as its own JSON block instead of the scrolling
// log — the point here is showing the model's answer, not a transcript.
// No new server route: `llm:probe` is already in `runner.ts`'s allowlist.
function runProbe() {
  probeBtn.disabled = true;
  probeStatus.textContent = 'probing…';
  probeStatus.className = 'tag running';
  probeOutput.hidden = true;
  probeOutput.textContent = '';
  var lines = [];

  streamRun(
    { command: 'llm:probe' },
    {
      onEvent: function (event) {
        handleProbeEvent(event, lines);
      },
      onDone: function () {
        probeBtn.disabled = false;
      },
      onHttpError: function (status, message) {
        probeStatus.textContent = status + ': ' + message;
        probeStatus.className = 'tag review';
        probeBtn.disabled = false;
      },
      onNetworkError: function (error) {
        probeStatus.textContent = 'request failed: ' + error.message;
        probeStatus.className = 'tag review';
        probeBtn.disabled = false;
      },
    },
  );
}

probeBtn.addEventListener('click', runProbe);
loadBackends();

// OC-02 — config read/write over `.env`. `GET /api/config` is the only data
// source for each field's resolved value and source badge. Save is per row,
// on purpose: clicking one row's button `PUT`s only that one key, so the
// partial-update contract the server implements (an omitted key keeps its
// existing line) is exercised for real by this form, not only by
// `config-api.test.ts`. A row's own input is never touched by any other
// row's save — re-rendering the whole table on every save would clobber
// whatever an operator is mid-typing in a different field.

var configLoading = document.getElementById('config-loading');
var configTable = document.getElementById('config-table');
var configTbody = document.getElementById('config-tbody');
var configLlamacpp = document.getElementById('config-llamacpp');

function findConfigField(fields, key) {
  for (var i = 0; i < fields.length; i++) {
    if (fields[i].key === key) return fields[i];
  }
  return null;
}

function saveConfigField(key) {
  var input = document.getElementById('cfg-value-' + key);
  var status = document.getElementById('cfg-status-' + key);
  var body = {};
  body[key] = input.value;

  status.textContent = 'saving…';
  status.className = 'tag running';

  fetch('/api/config', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
    .then(function (response) {
      return response.json().then(function (json) {
        return { status: response.status, body: json };
      });
    })
    .then(function (result) {
      if (result.status !== 200) {
        status.textContent = result.body.error || 'error ' + result.status;
        status.className = 'tag review';
        return;
      }
      var saved = findConfigField(result.body.fields, key);
      var sourceBadge = document.getElementById('cfg-source-' + key);
      if (saved && sourceBadge) {
        input.value = saved.value;
        sourceBadge.textContent = saved.source;
      }
      status.textContent = 'saved';
      status.className = 'tag auto';
    })
    .catch(function (error) {
      status.textContent = 'request failed: ' + error.message;
      status.className = 'tag review';
    });
}

function renderConfigRow(field) {
  var tr = document.createElement('tr');

  var nameCell = document.createElement('td');
  nameCell.className = 'name';
  nameCell.textContent = field.key;
  tr.appendChild(nameCell);

  var valueCell = document.createElement('td');
  var input = document.createElement('input');
  input.type = 'text';
  input.id = 'cfg-value-' + field.key;
  input.value = field.value;
  valueCell.appendChild(input);
  tr.appendChild(valueCell);

  var sourceCell = document.createElement('td');
  var badge = document.createElement('span');
  badge.className = 'tag';
  badge.id = 'cfg-source-' + field.key;
  badge.textContent = field.source;
  sourceCell.appendChild(badge);
  tr.appendChild(sourceCell);

  var actionCell = document.createElement('td');
  actionCell.className = 'actions';
  var saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.textContent = 'Save';
  saveBtn.addEventListener('click', function () {
    saveConfigField(field.key);
  });
  var status = document.createElement('span');
  status.id = 'cfg-status-' + field.key;
  status.className = 'tag';
  actionCell.appendChild(saveBtn);
  actionCell.appendChild(status);
  tr.appendChild(actionCell);

  return tr;
}

function renderLlamacpp(field) {
  var text = field.set ? field.value : '(not set)';
  configLlamacpp.textContent = text + ' — ' + field.note;
}

function loadConfig() {
  fetch('/api/config')
    .then(function (response) {
      return response.json();
    })
    .then(function (body) {
      configLoading.hidden = true;
      configTbody.innerHTML = '';
      body.fields.forEach(function (field) {
        configTbody.appendChild(renderConfigRow(field));
      });
      configTable.hidden = false;
      renderLlamacpp(body.llamacppBaseUrl);
    })
    .catch(function (error) {
      configLoading.textContent = 'failed to load config: ' + error.message;
    });
}

loadConfig();

// OC-10 — the corpus and ground-truth panel. `GET /api/corpus` is the only
// data source, including for `regenerate.allowed`/`regenerate.reasons`: this
// script never re-derives whether regeneration is safe, it only renders what
// the server already decided by running the real guards
// (`src/console/corpus-view.ts`). Neither `--overwrite-human-*` flag is named
// anywhere in this file, on purpose — see that module's own header for why
// the server-side reasons can never carry either one either.

var corpusBanner = document.getElementById('corpus-banner');
var corpusLoading = document.getElementById('corpus-loading');
var corpusStatusBody = document.getElementById('corpus-status-body');
var corpusManifestTag = document.getElementById('corpus-manifest-tag');
var corpusManifestSummary = document.getElementById('corpus-manifest-summary');
var corpusManifestTiers = document.getElementById('corpus-manifest-tiers');
var corpusLabelsTag = document.getElementById('corpus-labels-tag');
var corpusLabelsSummary = document.getElementById('corpus-labels-summary');
var corpusSplitsSummary = document.getElementById('corpus-splits-summary');
var corpusSealSummary = document.getElementById('corpus-seal-summary');
var corpusRefusal = document.getElementById('corpus-refusal');
var corpusRefusalReasons = document.getElementById('corpus-refusal-reasons');
var corpusResetYes = document.getElementById('corpus-reset-yes');
var corpusRegenBtn = document.getElementById('corpus-regen-btn');
var corpusFetchBtn = document.getElementById('corpus-fetch-btn');
var corpusSplitsBtn = document.getElementById('corpus-splits-btn');
var corpusValidateBtn = document.getElementById('corpus-validate-btn');
var corpusResetBtn = document.getElementById('corpus-reset-btn');
var corpusStatus = document.getElementById('corpus-status');
var corpusLog = document.getElementById('corpus-log');
var corpusRunning = false;
// Fail closed: stays false — Regenerate corpus stays disabled — until a
// `GET /api/corpus` response says otherwise, never enabled by default while
// that first request is still in flight.
var corpusRegenerateAllowed = false;

function corpusAppendLine(stream, text) {
  var line = document.createElement('div');
  line.className = 'logline ' + stream;
  line.textContent = text;
  corpusLog.appendChild(line);
  corpusLog.scrollTop = corpusLog.scrollHeight;
}

function setCorpusStatus(text, kind) {
  corpusStatus.textContent = text;
  corpusStatus.className = 'tag' + (kind ? ' ' + kind : '');
}

function updateCorpusButtons() {
  corpusFetchBtn.disabled = corpusRunning;
  corpusSplitsBtn.disabled = corpusRunning;
  corpusValidateBtn.disabled = corpusRunning;
  corpusResetBtn.disabled = corpusRunning || corpusResetYes.value !== '--yes';
  corpusRegenBtn.disabled = corpusRunning || !corpusRegenerateAllowed;
}

function handleCorpusEvent(event) {
  if (event.type === 'stdout' || event.type === 'stderr') {
    corpusAppendLine(event.type, typeof event.data === 'string' ? event.data : String(event.data));
    return;
  }
  if (event.type === 'exit') {
    var result = event.data || {};
    if (result.cancelled) setCorpusStatus('cancelled', 'review');
    else if (result.code === 0) setCorpusStatus('exit 0', 'auto');
    else setCorpusStatus('exit ' + result.code, 'review');
    return;
  }
  if (event.type === 'error') {
    setCorpusStatus('error: ' + event.data, 'review');
  }
}

function runCorpusCommand(body) {
  corpusLog.innerHTML = '';
  corpusRunning = true;
  updateCorpusButtons();
  setCorpusStatus('running: ' + body.command, 'running');

  streamRun(body, {
    onEvent: handleCorpusEvent,
    onDone: function () {
      corpusRunning = false;
      updateCorpusButtons();
      // Provenance can change under the operator after any of these five
      // actions, not just regenerate — fetch, assign, a hand edit in another
      // window — so always reload once the stream ends.
      loadCorpus();
    },
    onHttpError: function (status, message) {
      // Also the path a 409 from the shared run lock takes: this panel
      // competes with Run and Probe for the one slot, and `message` here is
      // already `problem.error`, e.g. "already running: queue".
      setCorpusStatus(status + ': ' + message, 'review');
      corpusRunning = false;
      updateCorpusButtons();
    },
    onNetworkError: function (error) {
      setCorpusStatus('request failed: ' + error.message, 'review');
      corpusRunning = false;
      updateCorpusButtons();
    },
  });
}

corpusRegenBtn.addEventListener('click', function () {
  runCorpusCommand({ command: 'generate:corpus' });
});
corpusFetchBtn.addEventListener('click', function () {
  runCorpusCommand({ command: 'fetch:corpus' });
});
corpusSplitsBtn.addEventListener('click', function () {
  runCorpusCommand({ command: 'assign:splits' });
});
corpusValidateBtn.addEventListener('click', function () {
  runCorpusCommand({ command: 'validate:golden' });
});
corpusResetYes.addEventListener('input', updateCorpusButtons);
corpusResetBtn.addEventListener('click', function () {
  runCorpusCommand({ command: 'reset', yes: true });
});

function provenanceTagClass(provenance) {
  return provenance === 'synthetic' ? 'tag auto' : 'tag review';
}

function renderCorpus(body) {
  corpusBanner.textContent = body.banner || '';

  corpusManifestTag.textContent = body.manifest.provenance;
  corpusManifestTag.className = provenanceTagClass(body.manifest.provenance);
  var manifestBits = [
    body.manifest.documentCount + ' documents',
    'generated by: ' + (body.manifest.generatedBy || '(none)'),
  ];
  if (body.manifest.readError) manifestBits.push('could not fully parse: ' + body.manifest.readError);
  corpusManifestSummary.textContent = manifestBits.join(' — ');
  corpusManifestTiers.textContent =
    'clean: ' + body.manifest.tierCounts.clean +
    ', degraded: ' + body.manifest.tierCounts.degraded +
    ', adversarial: ' + body.manifest.tierCounts.adversarial;

  corpusLabelsTag.textContent = body.labels.provenance;
  corpusLabelsTag.className = provenanceTagClass(body.labels.provenance);
  var labelBits = [
    body.labels.rowCount + ' rows',
    'dev: ' + body.labels.splitCounts.dev + ', test: ' + body.labels.splitCounts.test,
    body.labels.deadlineUnlabelled + ' deadline-unlabelled',
    body.labels.violations.length + ' validation violation(s)',
  ];
  if (body.labels.readError) labelBits.push('could not fully parse: ' + body.labels.readError);
  corpusLabelsSummary.textContent = labelBits.join(' — ');

  if (!body.splits.present) {
    corpusSplitsSummary.textContent = 'not yet written — run assign:splits';
  } else if (body.splits.readError) {
    corpusSplitsSummary.textContent = 'could not be read: ' + body.splits.readError;
  } else {
    corpusSplitsSummary.textContent =
      'dev: ' + body.splits.counts.dev + ', test: ' + body.splits.counts.test + ' (' + body.splits.algorithm + ')';
  }

  corpusSealSummary.textContent = 'sealed_at: ' + body.seal.sealed_at + ' — test_reads: ' + body.seal.reads;

  corpusRefusalReasons.innerHTML = '';
  if (body.regenerate.allowed) {
    corpusRefusal.hidden = true;
  } else {
    body.regenerate.reasons.forEach(function (reason) {
      var p = document.createElement('p');
      p.textContent = reason.artefact + ': ' + reason.detail;
      corpusRefusalReasons.appendChild(p);
    });
    corpusRefusal.hidden = false;
  }

  corpusRegenerateAllowed = body.regenerate.allowed;
  corpusBlockedCommands = body.regenerate.blockedCommands || [];
  updateCorpusButtons();
  updateRunEnabled();

  corpusStatusBody.hidden = false;
}

function loadCorpus() {
  fetch('/api/corpus')
    .then(function (response) {
      return response.json().then(function (body) {
        return { status: response.status, body: body };
      });
    })
    .then(function (result) {
      corpusLoading.hidden = true;
      if (result.status !== 200) {
        corpusBanner.textContent = (result.body && result.body.error) || 'error ' + result.status;
        return;
      }
      renderCorpus(result.body);
    })
    .catch(function (error) {
      corpusLoading.hidden = true;
      corpusBanner.textContent = 'failed to load corpus status: ' + error.message;
    });
}

loadCorpus();
