// OC-05 — the seal guard. `GET /api/seal` is read-only status, shown before
// anything is offered. `POST /api/seal/read` is the one action that can
// increment `test_reads`, and it is gated on typing the flag string exactly
// into a text field — not a checkbox, not `confirm()`. The button's disabled
// state here is UX only; `seal-view.ts`'s `applySealRead` re-checks the exact
// string server-side regardless of what this script does.

var FLAG = '--i-am-reading-the-seal';

var sealLoading = document.getElementById('seal-loading');
var sealStatus = document.getElementById('seal-status');
var sealCount = document.getElementById('seal-count');
var sealFiveWarning = document.getElementById('seal-five-warning');
var sealLog = document.getElementById('seal-log');
var sealConfirm = document.getElementById('seal-confirm');
var sealReadBtn = document.getElementById('seal-read-btn');
var sealReadStatus = document.getElementById('seal-read-status');
var sealResult = document.getElementById('seal-result');
var sealResultBanner = document.getElementById('seal-result-banner');
var sealResultEmpty = document.getElementById('seal-result-empty');
var sealResultTable = document.getElementById('seal-result-table');
var sealResultTbody = document.getElementById('seal-result-tbody');
var sealResultNote = document.getElementById('seal-result-note');

function renderStatus(seal) {
  sealCount.textContent =
    seal.reads + ' read' + (seal.reads === 1 ? '' : 's') + ' recorded' +
    (seal.sealed_at && seal.sealed_at !== 'never' ? ' since sealed at ' + seal.sealed_at : '') +
    '.';

  if (seal.reads >= 5) {
    sealFiveWarning.textContent =
      'test_reads is ' + seal.reads + '. A number computed from a split that has been read ' +
      'this many times is a number that has been tuned against, whatever the intention was.';
    sealFiveWarning.hidden = false;
  } else {
    sealFiveWarning.hidden = true;
  }

  sealLog.textContent =
    seal.readLog.length === 0 ? '(the test split has not been opened)' : seal.readLog.join('\n');
}

function updateReadEnabled() {
  sealReadBtn.disabled = sealConfirm.value !== FLAG;
}

function loadStatus() {
  fetch('/api/seal')
    .then(function (response) {
      return response.json();
    })
    .then(function (seal) {
      sealLoading.hidden = true;
      sealStatus.hidden = false;
      renderStatus(seal);
    })
    .catch(function (error) {
      sealLoading.textContent = 'failed to load the seal: ' + error.message;
    });
}

function renderResultRows(fields) {
  sealResultTbody.innerHTML = '';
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
    sealResultTbody.appendChild(tr);
  });
  sealResultTable.hidden = false;
}

function renderReadResult(body) {
  sealResult.hidden = false;
  sealResultBanner.textContent = body.banner;

  if (body.run) {
    sealResultEmpty.hidden = true;
    renderResultRows(body.run.fields);
    sealResultNote.textContent = 'run record: ' + body.file + ' (' + body.run.ran_at + ')';
    sealResultNote.hidden = false;
  } else {
    sealResultTable.hidden = true;
    sealResultNote.hidden = true;
    sealResultEmpty.textContent =
      'the read was recorded, but no test-split eval run exists yet — run ' +
      '`pnpm eval --split=test --i-am-reading-the-seal` first.';
    sealResultEmpty.hidden = false;
  }
}

function submitRead() {
  sealReadBtn.disabled = true;
  sealReadStatus.textContent = 'reading…';
  sealReadStatus.className = 'tag running';

  fetch('/api/seal/read', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirm: sealConfirm.value }),
  })
    .then(function (response) {
      return response.json().then(function (body) {
        return { status: response.status, body: body };
      });
    })
    .then(function (result) {
      if (result.status !== 200) {
        sealReadStatus.textContent = result.body.error || 'error ' + result.status;
        sealReadStatus.className = 'tag review';
        updateReadEnabled();
        return;
      }

      sealReadStatus.textContent = 'recorded';
      sealReadStatus.className = 'tag auto';
      renderStatus(result.body.seal);
      renderReadResult(result.body);

      // Typing is the friction, every time — clearing the field means a
      // second read needs a second deliberate type, not just a second click.
      sealConfirm.value = '';
      updateReadEnabled();
    })
    .catch(function (error) {
      sealReadStatus.textContent = 'request failed: ' + error.message;
      sealReadStatus.className = 'tag review';
      updateReadEnabled();
    });
}

sealConfirm.addEventListener('input', updateReadEnabled);
sealReadBtn.addEventListener('click', submitRead);

loadStatus();
