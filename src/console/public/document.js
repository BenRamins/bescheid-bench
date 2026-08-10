// OC-09 — document detail and the derivation trace (routes around backlog item A1
// / BL-A1, AMT-61 — the CLI issue itself stays open). Two independent panels
// on one page: the document list (`GET /api/documents`), filtered client-side
// by tier and gate decision so switching a filter never re-fetches, and the
// detail view (`GET /api/document/:docId`) for whichever doc id
// `location.pathname` names. No bundler, no router: plain script, same as
// `index.js`.

var DOCUMENT_PREFIX = '/document/';

function docIdFromLocation() {
  var path = location.pathname;
  if (path.indexOf(DOCUMENT_PREFIX) !== 0) return null;
  var rest = path.slice(DOCUMENT_PREFIX.length);
  return rest === '' ? null : decodeURIComponent(rest);
}

// ---- The document list, filterable by tier and gate decision --------------

var listBanner = document.getElementById('list-banner');
var listLoading = document.getElementById('list-loading');
var listFilters = document.getElementById('list-filters');
var filterTier = document.getElementById('filter-tier');
var filterGate = document.getElementById('filter-gate');
var listEmpty = document.getElementById('list-empty');
var listTable = document.getElementById('list-table');
var listTbody = document.getElementById('list-tbody');

var allDocuments = [];

function renderListRows() {
  var tier = filterTier.value;
  var gate = filterGate.value;
  var rows = allDocuments.filter(function (doc) {
    return (tier === '' || doc.tier === tier) && (gate === '' || doc.gateDecision === gate);
  });

  listTbody.innerHTML = '';
  rows.forEach(function (doc) {
    var tr = document.createElement('tr');

    var idCell = document.createElement('td');
    var link = document.createElement('a');
    link.href = DOCUMENT_PREFIX + encodeURIComponent(doc.docId);
    link.textContent = doc.docId;
    idCell.appendChild(link);

    var tierCell = document.createElement('td');
    tierCell.textContent = doc.tier;

    var doctypeCell = document.createElement('td');
    doctypeCell.textContent = doc.doctype;

    var gateCell = document.createElement('td');
    gateCell.textContent = doc.gateDecision;

    var confidenceCell = document.createElement('td');
    confidenceCell.className = 'num';
    confidenceCell.textContent = doc.confidence.toFixed(2);

    tr.appendChild(idCell);
    tr.appendChild(tierCell);
    tr.appendChild(doctypeCell);
    tr.appendChild(gateCell);
    tr.appendChild(confidenceCell);
    listTbody.appendChild(tr);
  });

  listTable.hidden = rows.length === 0;
  listEmpty.hidden = rows.length !== 0;
  listEmpty.textContent =
    allDocuments.length === 0
      ? 'no documents yet — run `pnpm pipeline` first.'
      : 'no documents match this filter.';
}

function populateTierOptions() {
  var tiers = [];
  allDocuments.forEach(function (doc) {
    if (tiers.indexOf(doc.tier) === -1) tiers.push(doc.tier);
  });
  tiers.sort().forEach(function (tier) {
    var option = document.createElement('option');
    option.value = tier;
    option.textContent = tier;
    filterTier.appendChild(option);
  });
}

function loadDocumentList() {
  fetch('/api/documents')
    .then(function (response) {
      return response.json().then(function (body) {
        return { status: response.status, body: body };
      });
    })
    .then(function (result) {
      listLoading.hidden = true;
      var body = result.body || {};
      listBanner.textContent = body.banner || '';

      allDocuments = body.documents || [];
      populateTierOptions();
      listFilters.hidden = false;
      renderListRows();
    })
    .catch(function (error) {
      listLoading.hidden = true;
      listEmpty.textContent = 'failed to load documents: ' + error.message;
      listEmpty.hidden = false;
    });
}

filterTier.addEventListener('change', renderListRows);
filterGate.addEventListener('change', renderListRows);
loadDocumentList();

// ---- One document's detail and derivation trace ----------------------------

var detailSection = document.getElementById('detail-section');
var detailBanner = document.getElementById('detail-banner');
var detailLoading = document.getElementById('detail-loading');
var detailError = document.getElementById('detail-error');
var detailBody = document.getElementById('detail-body');

var dDocId = document.getElementById('d-docid');
var dDoctype = document.getElementById('d-doctype');
var dProvenance = document.getElementById('d-provenance');
var dFieldsNone = document.getElementById('d-fields-none');
var dFieldsTable = document.getElementById('d-fields-table');
var dFieldsTbody = document.getElementById('d-fields-tbody');
var dOcrText = document.getElementById('d-ocr-text');
var dOcrNote = document.getElementById('d-ocr-note');
var dSignalsTbody = document.getElementById('d-signals-tbody');
var dCombined = document.getElementById('d-combined');
var dChecksList = document.getElementById('d-checks-list');
var dRuleApplied = document.getElementById('d-rule-applied');
var dService = document.getElementById('d-service');
var dStepsList = document.getElementById('d-steps-list');
var dDeadlineEnd = document.getElementById('d-deadline-end');
var dGate = document.getElementById('d-gate');

var FIELD_MARK_CLASS = {
  issuing_authority: 'span-a',
  aktenzeichen: 'span-b',
  bescheid_date: 'span-c',
};

// Renders `text` into `container` with every span in `spans`
// ({start, end, label, className}) wrapped in a <mark>. Spans are assumed
// non-overlapping — the three fields this project extracts never share page
// text — and are applied in ascending `start` order regardless of the order
// given, so a caller can pass them in field order.
function renderHighlightedText(container, text, spans) {
  container.innerHTML = '';
  var sorted = spans.slice().sort(function (a, b) {
    return a.start - b.start;
  });
  var cursor = 0;
  sorted.forEach(function (span) {
    if (span.start > cursor) {
      container.appendChild(document.createTextNode(text.slice(cursor, span.start)));
    }
    var mark = document.createElement('mark');
    mark.className = span.className;
    mark.title = span.label;
    mark.setAttribute('aria-label', span.label);
    mark.textContent = text.slice(span.start, span.end);
    container.appendChild(mark);
    cursor = Math.max(cursor, span.end);
  });
  if (cursor < text.length) {
    container.appendChild(document.createTextNode(text.slice(cursor)));
  }
}

// Acceptance criterion 5: a document with `fields: null` (OCR failure,
// unknown doctype, a schema violation) renders its reason rather than an
// empty panel. `fields_extracted` is always present in `checks[]` on exactly
// this path (`src/rules/checks.ts`), so the reason is never missing.
function renderFields(result, ocrText) {
  if (result.fields === null) {
    var reasonCheck = result.checks.filter(function (check) {
      return check.name === 'fields_extracted';
    })[0];
    dFieldsNone.textContent =
      'No fields were extracted — ' + (reasonCheck ? reasonCheck.reason : result.doctype_reason);
    dFieldsNone.hidden = false;
    dFieldsTable.hidden = true;
    dOcrText.hidden = true;
    dOcrNote.hidden = true;
    return;
  }

  dFieldsNone.hidden = true;
  dFieldsTbody.innerHTML = '';
  var spans = [];

  Object.keys(result.fields).forEach(function (name) {
    var field = result.fields[name];
    var tr = document.createElement('tr');

    var nameCell = document.createElement('td');
    nameCell.className = 'name';
    nameCell.textContent = name;

    var valueCell = document.createElement('td');
    valueCell.textContent = field.value;

    var confidenceCell = document.createElement('td');
    confidenceCell.className = 'num';
    confidenceCell.textContent = field.confidence.toFixed(2);

    var spanCell = document.createElement('td');
    if (field.source_span === null) {
      spanCell.textContent = 'not located on the page';
    } else {
      spanCell.textContent = 'chars ' + field.source_span.start + '..' + field.source_span.end;
      spans.push({
        start: field.source_span.start,
        end: field.source_span.end,
        label: name,
        className: FIELD_MARK_CLASS[name] || 'span-a',
      });
    }

    tr.appendChild(nameCell);
    tr.appendChild(valueCell);
    tr.appendChild(confidenceCell);
    tr.appendChild(spanCell);
    dFieldsTbody.appendChild(tr);
  });
  dFieldsTable.hidden = false;

  if (ocrText === null) {
    dOcrText.hidden = true;
    dOcrNote.textContent = 'OCR text is not cached for this document — spans cannot be highlighted.';
    dOcrNote.hidden = false;
  } else {
    dOcrNote.hidden = true;
    renderHighlightedText(dOcrText, ocrText, spans);
    dOcrText.hidden = false;
  }
}

// Acceptance criteria 3 and 4: three separately labelled values, never a
// blend — the lowest is named (never just "the smallest number"), and
// `document_confidence` is shown as their minimum with the deciding signal
// named, via `body.combinationRule` (`src/confidence/combine.ts`'s own text).
function renderSignals(result, lowestNames) {
  dSignalsTbody.innerHTML = '';
  Object.keys(result.signals).forEach(function (name) {
    var tr = document.createElement('tr');
    var nameCell = document.createElement('td');
    nameCell.className = 'name';
    nameCell.textContent = name + (lowestNames.indexOf(name) !== -1 ? ' (lowest)' : '');
    var valueCell = document.createElement('td');
    valueCell.className = 'num';
    valueCell.textContent = result.signals[name].toFixed(2);
    tr.appendChild(nameCell);
    tr.appendChild(valueCell);
    dSignalsTbody.appendChild(tr);
  });
}

function renderChecks(result) {
  dChecksList.innerHTML = '';
  result.checks.forEach(function (check) {
    var li = document.createElement('li');
    li.textContent =
      (check.passed ? 'PASS' : 'FAIL') + ' ' + check.name + ' (' + check.severity + ') — ' + check.reason;
    dChecksList.appendChild(li);
  });
}

// The numbered deadline derivation — formatted identically to `pnpm
// explain`'s own `N. [provision] rule` / `→ output` lines (`src/eval/explain.ts`),
// from the same `steps[]` the CLI reads, so the two surfaces read as one trace.
function renderSteps(result) {
  dStepsList.innerHTML = '';
  if (result.steps.length === 0) {
    var empty = document.createElement('li');
    empty.textContent = 'no steps — the derivation never started';
    dStepsList.appendChild(empty);
    return;
  }
  result.steps.forEach(function (step) {
    var li = document.createElement('li');
    var head = document.createElement('div');
    head.textContent = step.n + '. [' + step.provision + '] ' + step.rule;
    var out = document.createElement('div');
    out.className = 'step-out';
    out.textContent = '→ ' + step.output;
    li.appendChild(head);
    li.appendChild(out);
    dStepsList.appendChild(li);
  });
}

function renderDetail(body) {
  var result = body.result;

  detailBanner.textContent = body.banner || '';
  dDocId.textContent =
    result.doc_id + '  ' + result.doctype + '  tier=' + result.tier + ' split=' + result.split;
  dDoctype.textContent = 'classification: ' + result.doctype_reason;

  var provenance = result.provenance;
  dProvenance.textContent =
    'ocr=' +
    provenance.ocr_adapter +
    ' (' +
    provenance.ocr_source +
    ') llm=' +
    provenance.llm_adapter +
    ' mode=' +
    provenance.llm_mode +
    ' model=' +
    provenance.model +
    ' prompt=' +
    provenance.prompt_version +
    (provenance.repaired ? ' (repaired)' : '');

  renderFields(result, body.ocrText);
  renderSignals(result, body.lowestSignals);
  dCombined.textContent =
    'document_confidence ' + result.document_confidence.toFixed(2) + ' — ' + body.combinationRule;

  renderChecks(result);

  dRuleApplied.textContent = 'deadline derivation — ' + result.rule_applied;
  dService.textContent =
    'service assumption: ' +
    result.service_assumption +
    (result.bundesland === null ? '' : ', Bundesland ' + result.bundesland);
  renderSteps(result);
  dDeadlineEnd.textContent =
    result.deadline_status === 'resolved'
      ? 'deadline_end: ' + result.deadline_end
      : 'deadline_end: unresolved — ' + (result.unresolved_reason || 'no reason recorded');

  dGate.textContent =
    'gate: ' +
    result.gate_decision +
    ' at threshold ' +
    result.gate_threshold.toFixed(2) +
    ' — ' +
    result.gate_reason;

  detailBody.hidden = false;
}

function loadDocumentDetail(docId) {
  detailSection.hidden = false;
  detailLoading.hidden = false;

  fetch('/api/document/' + encodeURIComponent(docId))
    .then(function (response) {
      return response.json().then(function (body) {
        return { status: response.status, body: body };
      });
    })
    .then(function (result) {
      detailLoading.hidden = true;
      var body = result.body || {};
      if (result.status !== 200) {
        detailBanner.textContent = body.banner || '';
        detailError.textContent = body.error || 'error ' + result.status;
        detailError.hidden = false;
        detailBody.hidden = true;
        return;
      }
      detailError.hidden = true;
      renderDetail(body);
    })
    .catch(function (error) {
      detailLoading.hidden = true;
      detailError.textContent = 'failed to load document: ' + error.message;
      detailError.hidden = false;
    });
}

var currentDocId = docIdFromLocation();
if (currentDocId !== null) loadDocumentDetail(currentDocId);
