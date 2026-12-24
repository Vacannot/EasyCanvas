// A fake Canvas for tests: a real web server that behaves as Canvas does for a logged-in BROWSER (session cookie,
// "while(1);" before JSON, Link headers, X-CSRF-Token on changes), and a second one on another port and host name
// that plays Canvas's file host ("inst-fs"): downloads redirect to it, uploads go to it, it never sends CORS headers.
//
//   const fake = await startFakeCanvas({port: 0});
//   fake.url        "http://127.0.0.1:<port>"   Canvas. Log in by opening fake.url + "/login/fake" in a tab.
//   fake.filesUrl   "http://localhost:<port>"   the file host. Another NAME, as cookies ignore ports.
//   fake.state      what was asked, and the switches tests use (see class State)
//   await fake.close()
//
// The sample data is the Python app's test_app.py's (canvas_data, FakeQuizCanvas, HandInCanvas) with every date moved so
// that its "today" (2026-12-19 12:00 UTC) is now. test/e2e/fakecanvas-check.mjs compares the two.
import http from "node:http";
import crypto from "node:crypto";
import zlib from "node:zlib";

const SAMPLE_NOW = Date.UTC(2026, 11, 19, 12);
const HOUR = 3600 * 1000;
const COURSE_LISTS = new RegExp("^courses/\\d+/(assignments|modules|pages|folders|files|discussion_topics|quizzes|groups|" +
  "assignment_groups|users|students/submissions)$");
const LISTS = /^(courses|users\/self\/groups|groups\/\d+\/users|courses\/\d+\/modules\/\d+\/items)$/;
const UNAUTHENTICATED = {status: "unauthenticated", errors: [{message: "user authorization required"}]};

/** Put this in state.data in place of an answer to make Canvas refuse that path. */
export class Refusal {
  constructor(status, message) { this.status = status; this.message = message; }
}
export const refuse = (status, message = "") => new Refusal(status, message);

// ---------- small real files ----------

/** A real one-page PDF that says `text`. link: an address that a click anywhere on the page goes to. */
export function makePdf(text, fill = 0, link = null) {
  const line = `BT /F1 24 Tf 72 720 Td (${text.replace(/[\\()]/g, "\\$&")}) Tj ET`;
  const stream = (s) => `<< /Length ${s.length} >>\nstream\n${s}\nendstream`;
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R" +
      `${link ? ` /Annots [<< /Type /Annot /Subtype /Link /Rect [0 0 595 842] /A << /S /URI /URI (${link}) >> >>]` : ""} >>`,
    stream(line), "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"];
  if (fill) objs.push(stream("x".repeat(fill)));  // to make a bigger file
  let out = "%PDF-1.4\n";
  const at = [];
  objs.forEach((o, i) => { at.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  out += at.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("");
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

/** A zip of {name: string or Buffer}. */
export function makeZip(parts) {
  const files = [], table = [];
  let at = 0;
  for (const [name, value] of Object.entries(parts)) {
    const data = Buffer.from(value), packed = zlib.deflateRawSync(data), n = Buffer.from(name);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0); common.writeUInt16LE(0x800, 2); common.writeUInt16LE(8, 4);
    common.writeUInt16LE(0x5821, 8);  // a date (2024-01-01); the time stays 0
    common.writeUInt32LE(zlib.crc32(data), 10); common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(data.length, 18); common.writeUInt16LE(n.length, 22);
    const local = Buffer.concat([Buffer.from("PK\x03\x04"), common, n, packed]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(at, 10);
    table.push(Buffer.concat([Buffer.from("PK\x01\x02\x14\x00"), common, tail, n]));
    files.push(local);
    at += local.length;
  }
  const dir = Buffer.concat(table), end = Buffer.alloc(18);
  end.writeUInt16LE(table.length, 4); end.writeUInt16LE(table.length, 6);
  end.writeUInt32LE(dir.length, 8); end.writeUInt32LE(at, 12);
  return Buffer.concat([...files, dir, Buffer.from("PK\x05\x06"), end]);
}

const PNG = Buffer.from("89504e470d0a1a0a0000000d494844520000000100000001080600000" +
  "01f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082", "hex");
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><script>window.top.hacked=1' +
  '</script><rect width="40" height="20" fill="#0a7"/></svg>');
const NS = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
const RELS = 'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"';

export function makeDocx() {
  const w = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ${NS}`;
  return makeZip({
    "word/document.xml": `<w:document ${w}><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Lab 2: ` +
      "Filters</w:t></w:r></w:p><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Prepare</w:t></w:r><w:r><w:t " +
      'xml:space="preserve"> before &lt;script&gt; the lab.</w:t></w:r></w:p><w:p><w:r><w:drawing><a:blip ' +
      'r:embed="rId5"/></w:drawing></w:r></w:p></w:body></w:document>',
    "word/_rels/document.xml.rels": `<Relationships ${RELS}><Relationship Id="rId5" Target="media/image1.png"/></Relationships>`,
    "word/media/image1.png": PNG,
  });
}

export function makePptx() {
  const p = `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ${NS}`;
  return makeZip({
    "ppt/presentation.xml": `<p:presentation ${p}><p:sldIdLst><p:sldId r:id="rId1"/></p:sldIdLst></p:presentation>`,
    "ppt/_rels/presentation.xml.rels": `<Relationships ${RELS}><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>`,
    "ppt/slides/slide1.xml": `<p:sld ${p}><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>` +
      "<p:txBody><a:p><a:r><a:t>Bode plots</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:nvPr/></p:nvSpPr>" +
      '<p:txBody><a:p><a:pPr lvl="0"/><a:r><a:t>Magnitude</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
  });
}

export function makeXlsx() {
  const s = `xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ${NS}`;
  return makeZip({
    "xl/workbook.xml": `<workbook ${s}><sheets><sheet name="Measurements" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships ${RELS}><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
    "xl/sharedStrings.xml": `<sst ${s}><si><t>f (Hz)</t></si><si><t>Gain</t></si></sst>`,
    "xl/worksheets/sheet1.xml": `<worksheet ${s}><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c>` +
      '</row><row r="2"><c r="A2"><v>100</v></c><c r="B2"><v>0.5</v></c></row></sheetData></worksheet>',
  });
}

// ---------- the sample data ----------

function assignment(id, name, {types = ["online_upload"], due = null, sub = null, ...extra} = {}) {
  return {id, name, submission_types: types, due_at: due, points_possible: 10, published: true,
    html_url: `BASE/courses/1/assignments/${id}`, submission: sub || {workflow_state: "unsubmitted"}, ...extra};
}

// what Canvas's questions list looks like (with answer weights, which must never reach the page)
export const QUIZ_QUESTIONS = [
  {id: 1, question_type: "multiple_choice_question", question_text: "<p>2 + 2?</p><script>x()</script>",
    points_possible: 1, answers: [{id: 11, text: "4", weight: 100}, {id: 12, text: "5", weight: 0}]},
  {id: 2, question_type: "multiple_answers_question", question_text: "<p>Primes?</p>",
    answers: [{id: 21, text: "2", weight: 100}, {id: 22, text: "4", weight: 0}]},
  {id: 3, question_type: "fill_in_multiple_blanks_question", question_text: "<p>Roses are [color1]</p>",
    answers: [{id: 31, text: "red", blank_id: "color1", weight: 100}]},
  {id: 4, question_type: "multiple_dropdowns_question", question_text: "<p>Sky is [sky]</p>",
    answers: [{id: 41, text: "blue", blank_id: "sky"}, {id: 42, text: "green", blank_id: "sky"}]},
  {id: 5, question_type: "matching_question", question_text: "<p>Match</p>",
    answers: [{id: 51, text: "Sweden"}], matches: [{match_id: 501, text: "Stockholm"}]},
  {id: 6, question_type: "numerical_question", question_text: "<p>Pi?</p>", answers: [{id: 61, exact: 3.14}]},
  {id: 7, question_type: "essay_question", question_text: "<p>Explain</p>"},
  {id: 8, question_type: "text_only_question", question_text: "<p>Read this first</p>"},
];
export const QUIZ_TOKEN = "TOKEN-SECRET-123";

/** test_app.py's canvas_data(), by API path. `extras`: also course 4, with Office files, a zip and a text file. */
export function canvasData(base = "https://canvas.example", now = Date.now(), {extras = false} = {}) {
  const file = (id, folder_id, display_name, more = {}) => ({id, folder_id, display_name, ...more});
  const data = {
    "courses": [
      {id: 1, name: "Linear Algebra", course_code: "MVE001", term: {name: "HT26", start_at: "2026-09-01"},
        enrollments: [{type: "student", computed_current_score: 87.5, computed_current_grade: "4"}]},
      {id: 2, name: "Physics", course_code: "FFY002", term: {name: "HT26", start_at: "2026-09-01"},
        hide_final_grades: true, enrollments: [{type: "student"}]},
      {id: 9, access_restricted_by_date: true},  // no name: hidden from students by date
    ],
    "courses?completed": [
      {id: 3, name: "Old Course", course_code: "OLD003", term: {name: "VT25", start_at: "2025-01-15"}},
      {id: 1, name: "Linear Algebra"},  // also current: listed once
    ],
    "courses/1/assignments": [
      assignment(11, "Hand-in 1", {due: "2026-12-20T22:59:00Z",
        description: '<p>Read <a href="/courses/1/pages/reading-guide">the guide</a> and the ' +
          '<a href="BASE/courses/1/files/701/download">slides</a>.</p>' +
          '<script>alert(1)</script><img src="x" onerror="alert(2)">',
        rubric: [{id: "c1", description: "Correctness", points: 5,
          ratings: [{id: "r1", description: "Full marks", points: 5}, {id: "r2", description: "Some errors",
            points: 3}]}]}),
      assignment(12, "Quiz 1", {types: ["online_quiz"], quiz_id: 120,
        sub: {workflow_state: "graded", score: 8, grade: "8", submitted_at: "2026-12-01T10:00:00Z"}}),
      assignment(13, "Reading", {types: ["not_graded"]}),
      assignment(14, "Seminar", {types: ["discussion_topic"], discussion_topic: {id: 140},
        sub: {workflow_state: "submitted", submitted_at: "2026-12-02T10:00:00Z", late: true}}),
      assignment(15, "Exam", {types: ["on_paper"]}),
      assignment(16, "Lab", {sub: {workflow_state: "unsubmitted", missing: true}, due: "2026-11-01T10:00:00Z"}),
      assignment(17, "Excused", {sub: {excused: true}}),
      assignment(18, "Mobius", {types: ["external_tool"]}),
      assignment(19, "Draft", {published: false}),
    ],
    "courses/2/assignments": refuse(403, "closed"),
    "courses/3/assignments": [assignment(31, "Old hand-in", {sub: {workflow_state: "graded", grade: "Pass"}})],
    "courses/1/modules": [
      {id: 501, name: "Week 1", position: 1, items_count: 5, items: [
        {id: 601, position: 1, title: "Lecture 1 slides", type: "File", content_id: 701},
        {id: 604, position: 3, title: "Exercises.pdf", type: "File", content_id: 703},
        {id: 605, position: 4, title: "Old notes.pdf", type: "File", content_id: 704},
        {id: 606, position: 5, title: "Lab rules", type: "Page", page_url: "lab-rules"},
        {id: 602, position: 2, title: "Hand-in 1", type: "Assignment", content_id: 11,
          content_details: {due_at: "2026-12-20T22:59:00Z", points_possible: 10}},
      ]},
      {id: 502, name: "Week 2", position: 2, items_count: 1},  // big module: items come separately
    ],
    "courses/1": {id: 1, syllabus_body: '<h2>Grading</h2><p>See <a href="/courses/1/quizzes/41">the warm-up</a>.</p>'},
    "courses/1/quizzes": [
      {id: 41, title: "Warm-up quiz", quiz_type: "practice_quiz", question_count: 5, allowed_attempts: -1,
        points_possible: 5, description: "<p>Practice on vectors</p>"},
      {id: 42, title: "Graded quiz", quiz_type: "assignment", assignment_id: 11, time_limit: 30, points_possible: 10},
    ],
    "courses/1/quizzes/41/submissions": {quiz_submissions: [
      {attempt: 2, user_id: 5, score: 4, kept_score: 4, finished_at: "2026-11-02T10:00:00Z", workflow_state: "complete"}]},
    "courses/1/discussion_topics?discussions": [
      {id: 61, title: "Questions about vectors", message: "<p>Ask here</p>", author: {display_name: "Teacher"},
        discussion_subentry_count: 2, last_reply_at: "2026-11-03T09:00:00Z", unread_count: 1},
      {id: 62, title: "Post first", message: "<p>Introduce yourself</p>", discussion_subentry_count: 4},
    ],
    "courses/1/discussion_topics/61/view": {
      participants: [{id: 5, display_name: "Ada <script>"}, {id: 6, display_name: "Bo"}],
      view: [{id: 1, user_id: 5, message: "<p>What is a basis?</p>", created_at: "2026-11-02T08:00:00Z",
        replies: [{id: 2, user_id: 6, message: "<p>A spanning set, independent.</p>",
          created_at: "2026-11-03T09:00:00Z"}]}]},
    "courses/1/discussion_topics/62/view": refuse(403, "post first"),
    "users/self/groups": [{id: 71, name: "Lab group 3", course_id: 1, members_count: 2, join_level: "invitation_only"}],
    "groups/71/users": [{name: "Bo"}, {name: "Ada"}],
    "courses/1/groups": [
      {id: 71, name: "Lab group 3", members_count: 2, join_level: "invitation_only"},
      {id: 72, name: "Project team A", course_id: 1, members_count: 1, max_membership: 4,
        join_level: "parent_context_auto_join"},
      {id: 73, name: "Project team B", members_count: 4, max_membership: 4, join_level: "parent_context_auto_join"},
    ],
    "courses/1/users": [
      {id: 5, name: "Ada Lovelace", sortable_name: "Lovelace, Ada", enrollments: [{type: "StudentEnrollment"}]},
      {id: 6, name: "Teach Er", sortable_name: "Er, Teach", enrollments: [{type: "TeacherEnrollment"}]},
    ],
    "courses/1/modules/502/items": [
      {id: 603, position: 1, title: "Reading guide", type: "Page", page_url: "reading-guide",
        content_details: {locked_for_user: true}},
    ],
    "courses/1/pages": [
      {url: "reading-guide", page_id: 801, title: "Reading guide", updated_at: "2026-11-01T10:00:00Z"},
      {url: "start", page_id: 802, title: "Start here", front_page: true},
    ],
    "courses/1/folders": [{id: 901, full_name: "course files"}, {id: 902, full_name: "course files/Lectures"}],
    "courses/1/files": [
      file(701, 902, "Lecture 1.pdf", {"content-type": "application/pdf",
        updated_at: "2026-09-02T08:00:00Z", modified_at: "2026-09-02T08:00:00Z"}),
      file(702, 901, "Syllabus.pdf", {size: 2000}),
    ],
    "courses/1/files/703": file(703, 902, "Exercises.pdf", {updated_at: "2026-10-01T08:00:00Z"}),
    "courses/1/pages/reading-guide": {url: "reading-guide", title: "Reading guide", updated_at: "2026-11-01T10:00:00Z",
      body: '<p>See <a href="/courses/1/files/702">the syllabus</a>.</p>'},
    "courses/1/pages/start": {url: "start", title: "Start here", body: "<h2>Welcome</h2>", front_page: true},
    "courses/1/pages/lab-rules": {url: "lab-rules", title: "Lab rules", updated_at: "2026-09-05T10:00:00Z",
      body: '<p>Rules</p><img src="/courses/1/files/705/preview" alt="lab photo">'},
    "courses/1/students/submissions": [
      {assignment_id: 11, user_id: 5, workflow_state: "graded", score: 7, grade: "7",
        submitted_at: "2026-12-19T10:00:00Z", submission_type: "online_upload", attempt: 1,
        attachments: [{display_name: "answer.pdf", size: 100, url: "BASE/files/9/download?verifier=SUBMISSION"}],
        submission_comments: [{author_name: "Teacher", comment: "Good work", created_at: "2026-12-20T10:00:00Z",
          attachments: [{display_name: "notes.pdf"}]}],
        rubric_assessment: {c1: {points: 3, rating_id: "r2", comments: "Check step 2"}}},
      {assignment_id: 13, user_id: 5, workflow_state: "unsubmitted"},  // not a task: left out
    ],
    "courses/1/files/701": file(701, undefined, "Lecture 1.pdf",
      {updated_at: "2026-09-02T08:00:00Z", modified_at: "2026-09-02T08:00:00Z"}),
    "courses/1/files/702": file(702, undefined, "Syllabus.pdf", {size: 2000, locked_for_user: true}),
    "courses/1/files/705": file(705, undefined, "photo.png", {"content-type": "image/png"}),
    "courses/1/files/706": file(706, undefined, "diagram.svg", {"content-type": "image/svg+xml"}),
    "courses/1/discussion_topics": [
      {id: 1001, title: "Welcome", posted_at: "2026-09-01T08:00:00Z", author: {display_name: "Teacher"},
        message: "<p>Hello <b>class</b>!</p>" + "x".repeat(500)},
    ],
    // FakeQuizCanvas
    "courses/1/quizzes/41": {id: 41, one_question_at_a_time: false, allowed_attempts: -1, question_count: 8,
      time_limit: null, question_types: ["multiple_choice_question", "essay_question"]},
    "courses/1/quizzes/42": {id: 42, one_question_at_a_time: true, cant_go_back: true},
    "users/self": {id: 5, name: "Ada Lovelace", short_name: "Ada", sortable_name: "Lovelace, Ada"},
  };
  // the files' bytes, by file id: {verifier, type, bytes}
  const files = {
    701: {verifier: "V1", type: "application/pdf", bytes: makePdf("Lecture 1: vectors and bases")},
    703: {verifier: "V3", type: "application/pdf", bytes: makePdf("Exercises for week 1")},
    705: {verifier: "P", type: "image/png", bytes: PNG},
    706: {verifier: "S", type: "image/svg+xml", bytes: SVG},
    9: {verifier: "SUBMISSION", type: "application/pdf", bytes: makePdf("My answer")},
  };
  if (extras) {
    data.courses.splice(2, 0, {id: 4, name: "Signals and Systems", course_code: "SSY004",
      term: {name: "HT26", start_at: "2026-09-01"}, enrollments: [{type: "student"}]});
    data["courses/4"] = {id: 4, syllabus_body: "<p>The labs are mandatory.</p>"};
    data["courses/4/assignments"] = [
      assignment(401, "Lab 2", {due: "2026-12-26T16:00:00Z", types: ["online_upload", "online_text_entry",
        "online_url"],
        allowed_attempts: 3, html_url: "BASE/courses/4/assignments/401",
        description: '<p>See <a href="/courses/4/files/711">the lab guide</a> and ' +
          '<a href="/courses/4/files/714">the code</a>.</p>'}),
    ];
    data["courses/4/folders"] = [{id: 904, full_name: "course files"}, {id: 905, full_name: "course files/Lab 2"}];
    data["courses/4/files"] = [];
    const office = "application/vnd.openxmlformats-officedocument.";
    const add = (id, name, type, bytes) => {
      const meta = file(id, 905, name, {"content-type": type, updated_at: "2026-12-01T08:00:00Z",
        modified_at: "2026-12-01T08:00:00Z"});
      data["courses/4/files"].push(meta);
      data[`courses/4/files/${id}`] = {...meta};
      files[id] = {verifier: "X" + id, type, bytes};
    };
    add(711, "Lab 2 guide.docx", office + "wordprocessingml.document", makeDocx());
    add(712, "Lab 2 slides.pptx", office + "presentationml.presentation", makePptx());
    add(713, "Lab 2 measurements.xlsx", office + "spreadsheetml.sheet", makeXlsx());
    add(714, "Lab 2 code.zip", "application/zip", makeZip({"lab2/main.m": "x = 1:10;\nplot(x)\n",
      "lab2/README.txt": "Run main.m",
      "lab2/plot.png": PNG, "lab2/sheet.pdf": makePdf("Inside the zip")}));
    add(715, "Lab 2 notes.txt", "text/plain", Buffer.from("Bring a USB stick.\n<b>not bold</b>\n"));
  }
  const shift = Math.round((now - SAMPLE_NOW) / HOUR) * HOUR;
  const filled = move(data, (text) => {
    if (/^\d{4}-\d\d-\d\dT[\d:]+Z$/.test(text)) return iso(Date.parse(text) + shift);
    if (/^\d{4}-\d\d-\d\d$/.test(text)) return iso(Date.parse(text) + shift).slice(0, 10);
    return text.replaceAll("BASE", base);
  });
  for (const [path, value] of Object.entries(filled)) {  // sizes and download addresses, as the files really are
    for (const f of path.endsWith("/files") ? value : /\/files\/\d+$/.test(path) ? [value] : []) {
      if (files[f.id]) describeFile(f, files[f.id], base);
      if (f.folder_id === undefined) delete f.folder_id;
    }
  }
  filled.files = files;
  return filled;
}

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

function describeFile(meta, file, base) {
  meta.size = file.bytes.length;
  meta.url = `${base}/files/${meta.id}/download?download_frd=1&verifier=${file.verifier}`;
}

function move(value, text) {
  if (typeof value === "string") return text(value);
  if (Array.isArray(value)) return value.map((v) => move(v, text));
  if (value && typeof value === "object" && !(value instanceof Refusal)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, move(v, text)]));
  }
  return value;
}

// ---------- what tests can see and change ----------

export class State {
  constructor(data) {
    /** The answers, by API path (no "/api/v1/", no parameters), plus `files`: {id: {verifier, type, bytes}}. */
    this.data = data;
    /** Every request: {server: "canvas"|"files", method, path, query: URLSearchParams, headers, cookies: {name: value},
     *  origin, body (parsed), raw (Buffer), status}. */
    this.requests = [];
    this.uploads = [];        // {params, filename, type, bytes, credentials: true if a cookie or a sign-in came along}
    this.leaks = [];          // requests to the file host that carried a Canvas cookie (answered with 400)
    this.confirms = [];       // upload confirmations: {id, signedIn}
    this.saved = {};          // quiz answers, by question id
    this.sessions = new Set();
    this.delay = 0;           // ms before every answer, or (request) => ms
    /** How an upload is answered: "201" (Location and {id}), "303" (to Canvas's confirm address), or "301". */
    this.uploadMode = "201";
    /** What a signed-out API request gets: "401", "login" (redirect to Canvas's login page) or "sso" (to another
     * site). */
    this.signedOut = "401";
    this.sameSite = "";       // SameSite of the cookies /login/fake sets ("Lax", "Strict"; "" leaves it out)
    this.filesHost = "localhost";  // the name downloads redirect to; "files.localhost" is one no permission covers
    this.failures = [];
    this.tickets = new Map(); // file host path -> {bytes, type, name} or {upload}
    this.nextFile = 901;
  }

  /** The next `times` requests whose path contains (or matches) `what` fail. how: 500, 429, any status,
   *  "rate limit" (403 "Rate Limit Exceeded"), "drop" (the connection closes) or "cut" (the answer stops half-way). */
  fail(what, how = 500, times = 1) { this.failures.push({what, how, times}); }

  /** The server forgets every session, as when a login expires. The browser keeps its (now useless) cookies. */
  logout() { this.sessions.clear(); }

  /** API paths asked for, in order ("courses/1/files"). Changes: only POST, PUT and DELETE, as "METHOD path". */
  paths() { return this.requests.filter((r) => r.api).map((r) => r.api); }
  changes() { return this.requests.filter((r) => r.api && r.method !== "GET").map((r) => `${r.method} ${r.api}`); }
  clearLog() { for (const list of [this.requests, this.uploads, this.leaks, this.confirms]) list.length = 0; }

  /** Give a file new bytes (a teacher uploaded a new version): sizes, dates and addresses follow. */
  updateFile(id, bytes, {verifier = "V" + crypto.randomBytes(3).toString("hex"), when = new Date()} = {}) {
    const file = this.data.files[id] || (this.data.files[id] = {type: "application/octet-stream"});
    Object.assign(file, {bytes: Buffer.from(bytes), verifier});
    for (const [path, value] of Object.entries(this.data)) {
      if (path === "files" || !/\/files(\/\d+)?$/.test(path)) continue;
      for (const f of Array.isArray(value) ? value : [value]) {
        if (f.id !== id) continue;
        describeFile(f, file, this.base);
        f.updated_at = f.modified_at = iso(when);
      }
    }
  }
}

// ---------- the servers ----------

const readBody = (req) => new Promise((done, failed) => {
  const parts = [];
  req.on("data", (p) => parts.push(p)).on("end", () => done(Buffer.concat(parts))).on("error", failed);
});

function cookiesOf(req) {
  const out = {};
  for (const part of (req.headers.cookie || "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0) out[part.slice(0, at).trim()] = part.slice(at + 1).trim();
  }
  return out;
}

const decode = (text) => { try { return decodeURIComponent(text); } catch { return null; } };

function parseBody(raw, type = "") {
  if (/^application\/json/i.test(type)) {
    try { return JSON.parse(raw.toString()); } catch { return null; }
  }
  if (/^multipart\/form-data/i.test(type)) return parseMultipart(raw, /boundary="?([^";]+)/i.exec(type)?.[1]);
  const out = {};
  for (const [k, v] of new URLSearchParams(raw.toString())) {
    if (k.endsWith("[]")) (out[k] ||= []).push(v);
    else out[k] = v;
  }
  return out;
}

/** {params: {name: text}, order: [names], file: {filename, type, bytes}} */
function parseMultipart(raw, boundary) {
  const out = {params: {}, order: [], file: null}, mark = Buffer.from("--" + boundary);
  let at = raw.indexOf(mark);
  while (at >= 0) {
    const next = raw.indexOf(mark, at + mark.length);
    if (next < 0) break;
    const part = raw.subarray(at + mark.length + 2, next - 2), split = part.indexOf("\r\n\r\n");
    const head = part.subarray(0, split).toString(), body = Buffer.from(part.subarray(split + 4));
    const name = /[; ]name="([^"]*)"/.exec(head)?.[1], filename = /filename="([^"]*)"/.exec(head)?.[1];
    out.order.push(name);
    if (filename === undefined) out.params[name] = body.toString();
    else out.file = {filename, type: /content-type:\s*(\S+)/i.exec(head)?.[1] || "", bytes: body};
    at = next;
  }
  return out;
}

const listen = (server, port) => new Promise((done, failed) => {
  server.once("error", failed);
  server.listen(port, "127.0.0.1", () => done(server.address().port));
});

export async function startFakeCanvas({port = 0, extras = false, now = Date.now()} = {}) {
  const canvas = http.createServer((req, res) => handle(req, res, "canvas"));
  const files = http.createServer((req, res) => handle(req, res, "files"));
  const url = `http://127.0.0.1:${await listen(canvas, port)}`;
  const filesPort = await listen(files, 0);
  const filesUrl = `http://localhost:${filesPort}`;
  const state = new State(canvasData(url, now, {extras}));
  state.base = url;
  const data = state.data;

  async function handle(req, res, server) {
    try {
      const u = new URL(req.url, url), cookies = cookiesOf(req);
      const raw = await readBody(req);
      const log = {server, method: req.method, path: u.pathname, query: u.searchParams, headers: req.headers, cookies,
        origin: req.headers.origin ?? null, raw, body: raw.length ? parseBody(raw, req.headers["content-type"]) : null,
        api: server === "canvas" && u.pathname.startsWith("/api/v1/") ? u.pathname.slice(8) : null};
      state.requests.push(log);
      res.on("finish", () => { log.status = res.statusCode; });
      const wait = typeof state.delay === "function" ? state.delay(log) : state.delay;
      if (wait) await new Promise((r) => setTimeout(r, wait));
      const failure = nextFailure(u.pathname + u.search);
      if (failure === "drop") return req.socket.destroy();
      if (failure === "cut") {
        res.writeHead(200, {"Content-Type": "application/json", "Content-Length": 1000});
        res.write("while(1);[");
        return setTimeout(() => req.socket.destroy(), 20);
      }
      if (failure === "rate limit") return send(res, 403, "403 Forbidden (Rate Limit Exceeded)\n", "text/plain");
      if (failure) return json(res, failure, {errors: [{message: "An error occurred."}]}, false);
      await (server === "canvas" ? canvasAnswer : filesAnswer)(req, res, u, log);
    } catch (e) {
      if (!res.headersSent) send(res, 599, `fake Canvas broke: ${e.stack}`, "text/plain");  // a bug here, not a test's
      else res.destroy();
    }
  }

  function nextFailure(address) {
    const at = state.failures.findIndex((f) => f.times > 0
      && (f.what instanceof RegExp ? f.what.test(address) : address.includes(f.what)));
    if (at < 0) return null;
    const f = state.failures[at];
    if (--f.times === 0) state.failures.splice(at, 1);
    return f.how;
  }

  // ---------- Canvas ----------
  function send(res, status, body, type = "text/html; charset=utf-8", headers = {}) {
    res.writeHead(status, {"Content-Type": type, "Content-Length": Buffer.byteLength(body), ...headers});
    res.end(body);
  }

  function json(res, status, value, guard = true, headers = {}) {  // guard: what Canvas adds for browser sessions
    send(res, status, (guard ? "while(1);" : "") + JSON.stringify(value), "application/json; charset=utf-8",
      {"Cache-Control": "max-age=0, private, must-revalidate", ...headers});
  }

  const redirect = (res, to, status = 302, headers = {}) => send(res, status, "", "text/html", {Location: to,
    ...headers});
  const problem = (res, status, message) => json(res, status, {status: status === 404 ? "not_found" : "unauthorized",
    errors: [{message: message || (status === 404 ? "The specified resource does not exist."
      : "user not authorized to perform that action")}]});
  const signedIn = (log) => state.sessions.has(log.cookies._normandy_session);

  function login(res, u) {
    const id = crypto.randomBytes(16).toString("base64url");
    state.sessions.add(id);
    // always with the characters that make decoding matter: + / =
    const csrf = "+/" + crypto.randomBytes(43).toString("base64") + "==";
    const same = state.sameSite ? `; SameSite=${state.sameSite}` : "";
    const set = [`_normandy_session=${id}; Path=/; HttpOnly${same}`,
      `_csrf_token=${encodeURIComponent(csrf)}; Path=/${same}`];
    if (u.searchParams.has("probe")) {  // one cookie of each kind, to see which ones an extension's requests carry
      set.push("probe_none=1; Path=/; SameSite=None; Secure", "probe_lax=1; Path=/; SameSite=Lax",
        "probe_strict=1; Path=/; SameSite=Strict", "probe_plain=1; Path=/");
    }
    send(res, 200, "<!doctype html><title>Dashboard</title><p>You are logged in.</p>", undefined, {"Set-Cookie": set});
  }

  async function canvasAnswer(req, res, u, log) {
    const path = u.pathname;
    if (path === "/login/fake") return login(res, u);
    if (path === "/logout") {
      state.sessions.delete(log.cookies._normandy_session);
      return send(res, 200, "<!doctype html><title>Logged out</title>", undefined, {"Set-Cookie": [
        "_normandy_session=; Path=/; Max-Age=0", "_csrf_token=; Path=/; Max-Age=0"]});
    }
    if (path.startsWith("/login")) return send(res, 200, "<!doctype html><title>Log in to Canvas</title><form></form>");
    const change = !["GET", "HEAD", "OPTIONS"].includes(req.method);
    const inApi = log.api !== null;
    const confirm = /^files\/(\d+)\/create_success$/.exec(log.api || "");
    if (confirm) state.confirms.push({id: +confirm[1], signedIn: signedIn(log)});

    const download = /^\/(?:(?:courses|users|groups)\/\d+\/)?files\/(\d+)\/(?:download|preview)$/.exec(path);
    if (download && !change) return fileAddress(res, u, log, +download[1]);
    if (!signedIn(log)) {
      if (!inApi || state.signedOut === "login") return redirect(res, url + "/login/canvas");
      if (state.signedOut === "sso") return redirect(res, filesUrl + "/sso/login");
      return json(res, 401, UNAUTHENTICATED, false);
    }
    if (change) {
      const token = req.headers["x-csrf-token"], cookie = decode(log.cookies._csrf_token || "");
      if (!token || token !== cookie) {
        return json(res, 422, {status: "unprocessable_entity", errors: [{message: "Invalid Authenticity Token"}]});
      }
      return inApi ? changeAnswer(res, req.method, log.api, log.body || {}) : problem(res, 404);
    }
    if (inApi) return apiAnswer(res, u, log.api);
    return send(res, 200, "<!doctype html><title>Canvas</title><p>A Canvas page.</p>");
  }

  /** Canvas's own address of a file: it sends you on to the file host with a short-lived ticket. */
  function fileAddress(res, u, log, id) {
    const file = data.files[id];
    const locked = Object.entries(data).some(([p, v]) => p.endsWith(`/files/${id}`) && v.locked_for_user);
    if (!signedIn(log) && !(file && u.searchParams.get("verifier") === file.verifier)) return redirect(res, url
      + "/login/canvas");
    if (!file || locked) return problem(res, locked ? 403 : 404);
    const name = Object.entries(data).find(([p, v]) => p.endsWith(`/files/${id}`) && v.display_name)?.[1].display_name
      || "file";
    const at = `/files/${crypto.randomUUID()}/${encodeURIComponent(name)}`;
    state.tickets.set(at, {...file, name});
    redirect(res, `http://${state.filesHost}:${filesPort}${at}?token=${crypto.randomBytes(12).toString("hex")}&download=1`);
  }

  function assignmentNow(course, id) {
    const path = `courses/${course}/assignments/${id}`;
    if (data[path]) return data[path];
    const list = data[`courses/${course}/assignments`];
    return Array.isArray(list) ? list.find((a) => a.id === id) : undefined;
  }

  function apiAnswer(res, u, path) {
    const q = u.searchParams;
    let m;
    if ((m = /^files\/(\d+)\/create_success$/.exec(path))) return json(res, 200, {id: +m[1], display_name: "x"});
    if ((m = /^quiz_submissions\/(\d+)\/questions$/.exec(path)) && !data[path]) {
      const sub = quizSubs(41).find((s) => s.id === +m[1]);
      if (!sub) return problem(res, 404);
      const done = sub.workflow_state === "complete";  // a finished attempt says right/wrong but not your answers
      return json(res, 200, {quiz_submission_questions: QUIZ_QUESTIONS.map((x) => done
        ? {...x, answer: null, correct: x.id === 1} : {...x, answer: state.saved[x.id] ?? null})});
    }
    if ((m = /^courses\/\d+\/quizzes\/(\d+)\/submissions\/(\d+)\/time$/.exec(path))) {
      const sub = quizSubs(+m[1]).find((s) => s.id === +m[2]);
      if (!sub) return problem(res, 404);
      return json(res, 200, {end_at: sub.end_at, time_left: Math.max(0,
        Math.round((Date.parse(sub.end_at) - Date.now()) / 1000))});
    }
    let key = path;
    if (path === "courses" && q.get("enrollment_state") === "completed") key += "?completed";
    if (path.endsWith("/discussion_topics") && !q.has("only_announcements")) key += "?discussions";
    let value = data[key];
    if (value === undefined && (m = /^courses\/(\d+)\/assignments\/(\d+)$/.exec(path))) value = assignmentNow(m[1],
      +m[2]);
    if (value !== undefined && /^courses\/\d+\/assignments\/\d+$/.test(path) && !(value instanceof Refusal)) {
      value = {can_submit: true, ...value};
    }
    if (value === undefined && (m = /^courses\/(\d+)\/assignments\/(\d+)\/submissions\/self$/.exec(path))) {
      value = assignmentNow(m[1], +m[2])?.submission;
    }
    if (value === undefined && (m = /^files\/(\d+)$/.exec(path))) {
      value = Object.entries(data).find(([p]) => p.endsWith("/files/" + m[1]))?.[1];
    }
    if (value === undefined && (m = /^courses\/(\d+)\/files\/(\d+)$/.exec(path))
      && Array.isArray(data[`courses/${m[1]}/files`])) {
      value = data[`courses/${m[1]}/files`].find((f) => f.id === +m[2]);
    }
    if (value === undefined && /^courses\/\d+\/quizzes\/\d+\/submissions$/.test(path)) value = {quiz_submissions: []};
    if (value === undefined && (LISTS.test(path) || COURSE_LISTS.test(path))) value = [];
    if (value === undefined) return problem(res, 404);
    if (value instanceof Refusal) return problem(res, value.status, value.message);
    if (!Array.isArray(value)) return json(res, 200, value);
    // Canvas gives 10 at a time unless asked for more, and never more than 100
    const per = Math.min(100, Math.max(1, parseInt(q.get("per_page"), 10) || 10));
    const page = Math.max(1, parseInt(q.get("page"), 10) || 1), last = Math.max(1, Math.ceil(value.length / per));
    const link = (n, rel) => {
      const to = new URL(u.pathname + u.search, url);
      to.searchParams.set("page", n);
      to.searchParams.set("per_page", per);
      return `<${to.href}>; rel="${rel}"`;
    };
    const links = [link(page, "current"), page < last && link(page + 1, "next"), page > 1 && link(page - 1, "prev"),
      link(1, "first"), link(last, "last")].filter(Boolean);
    json(res, 200, value.slice((page - 1) * per, page * per), true, {Link: links.join(",")});
  }

  const quizSubs = (id) => (data[`courses/1/quizzes/${id}/submissions`] ||= {quiz_submissions: []}).quiz_submissions;

  function changeAnswer(res, method, path, body) {
    let m;
    if ((m = /^groups\/(\d+)\/memberships(\/self)?$/.exec(path))) return groupChange(res, method, +m[1], Boolean(m[2]));
    if ((m = /^courses\/(\d+)\/quizzes\/(\d+)\/submissions$/.exec(path)) && method === "POST") {
      const quiz = data[`courses/${m[1]}/quizzes/${m[2]}`], subs = quizSubs(+m[2]);
      if (!quiz) return problem(res, 404);
      if (subs.some((s) => s.workflow_state === "untaken")) return problem(res, 409,
        "a quiz submission already exists");
      const attempt = Math.max(0, ...subs.map((s) => s.attempt)) + 1;
      const sub = {id: 900 + subs.filter((s) => s.id >= 900).length, user_id: data["users/self"].id, attempt, workflow_state: "untaken",
        validation_token: QUIZ_TOKEN, end_at: iso(Date.now() + 30 * 60 * 1000)};
      subs.push(sub);
      state.saved = {};
      return json(res, 200, {quiz_submissions: [sub]});
    }
    if ((m = /^quiz_submissions\/(\d+)\/questions$/.exec(path)) && method === "POST") {
      const bad = badAttempt(res, +m[1], body);
      if (bad) return bad;
      for (const q of body.quiz_questions) state.saved[q.id] = q.answer;
      return json(res, 200, {quiz_submission_questions: []});
    }
    if ((m = /^courses\/\d+\/quizzes\/\d+\/submissions\/(\d+)\/complete$/.exec(path)) && method === "POST") {
      const bad = badAttempt(res, +m[1], body);
      if (bad) return bad;
      const sub = quizSubs(41).find((s) => s.id === +m[1]);
      Object.assign(sub, {workflow_state: "complete", score: 3, kept_score: 4, finished_at: iso(Date.now())});
      return json(res, 200, {quiz_submissions: [{...sub, quiz_points_possible: 5, result_url: url + "/r"}]});
    }
    if ((m = /^courses\/(\d+)\/assignments\/(\d+)\/submissions\/self\/files$/.exec(path)) && method === "POST") {
      if (!assignmentNow(m[1], +m[2])) return problem(res, 404);
      const at = "/upload/" + crypto.randomUUID();
      state.tickets.set(at, {upload: true, wants: body});
      return json(res, 200, {upload_url: filesUrl + at, upload_params: {key: "k1", Policy: "p", filename: body.name}});
    }
    if ((m = /^courses\/(\d+)\/assignments\/(\d+)\/submissions$/.exec(path)) && method === "POST") {
      const a = assignmentNow(m[1], +m[2]), kind = body["submission[submission_type]"];
      if (!a) return problem(res, 404);
      const ids = (body["submission[file_ids][]"] || []).map(Number);
      const have = {online_text_entry: body["submission[body]"], online_url: body["submission[url]"],
        online_upload: ids.length && ids.every((id) => state.uploads.some((x) => x.id === id))}[kind];
      if (!have || !a.submission_types.includes(kind)) {
        return json(res, 400, {errors: [{message: "Invalid submission"}]});
      }
      a.submission ||= {};
      Object.assign(a.submission, {user_id: data["users/self"].id, workflow_state: "submitted", submitted_at: iso(Date.now()), submission_type: kind,
        attempt: (a.submission.attempt || 0) + 1});
      return json(res, 201, a.submission);
    }
    return problem(res, 404);
  }

  function badAttempt(res, id, body) {
    const sub = quizSubs(41).find((s) => s.id === id);
    if (!sub || sub.workflow_state !== "untaken") return problem(res, 400, "already complete") ?? true;
    if (body.validation_token !== QUIZ_TOKEN || Number(body.attempt) !== sub.attempt) {
      return problem(res, 403, "invalid token") ?? true;
    }
    return null;
  }

  function groupChange(res, method, id, self) {
    const mine = data["users/self/groups"];
    if (method === "POST" && !self) {
      const group = Object.entries(data).filter(([p]) => /^courses\/\d+\/groups$/.test(p)).flatMap(([, v]) => v)
        .find((g) => g.id === id);
      if (!group || !group.join_level.includes("auto_join")) return problem(res, 403);
      mine.push({...group, members_count: group.members_count + 1});
      data[`groups/${id}/users`] = [{name: "Me"}];
      return json(res, 200, {id: 1, group_id: id, user_id: 5, workflow_state: "accepted"});
    }
    if (method === "DELETE" && self) {
      data["users/self/groups"] = mine.filter((g) => g.id !== id);
      return json(res, 200, {ok: true});
    }
    return problem(res, 404);
  }

  // ---------- the file host: no CORS headers, ever ----------
  function filesAnswer(req, res, u, log) {
    const leaked = Object.keys(log.cookies).some((n) => ["_normandy_session", "_csrf_token"].includes(n));
    if (leaked || req.headers["x-csrf-token"]) {
      state.leaks.push(log);
      return send(res, 400, "a Canvas cookie came along", "text/plain");
    }
    if (u.pathname === "/sso/login") return send(res, 200,
      "<!doctype html><title>University login</title><form></form>");
    const ticket = state.tickets.get(u.pathname);
    if (!ticket) return send(res, 404, "no such file", "text/plain");
    if (ticket.upload) return req.method === "POST" ? uploaded(req, res, log) : send(res, 405, "", "text/plain");
    const {bytes, type, name} = ticket, size = bytes.length;
    const headers = {"Content-Type": type, "Accept-Ranges": "bytes",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`};
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
    if (!range || (!range[1] && !range[2])) {
      res.writeHead(200, {...headers, "Content-Length": size});
      return res.end(bytes);
    }
    const from = range[1] ? +range[1] : Math.max(0, size - +range[2]);
    const to = range[1] && range[2] ? Math.min(+range[2], size - 1) : size - 1;
    if (from >= size || from > to) {
      return send(res, 416, "", "text/plain", {"Content-Range": `bytes */${size}`});
    }
    res.writeHead(206, {...headers, "Content-Range": `bytes ${from}-${to}/${size}`, "Content-Length": to - from + 1});
    res.end(bytes.subarray(from, to + 1));
  }

  function uploaded(req, res, log) {
    const {params = {}, order = [], file} = log.body || {};
    if (!file || order.at(-1) !== "file") return send(res, 400, "the file must come last", "text/plain");
    const id = state.nextFile++;
    state.uploads.push({id, params, filename: file.filename, type: file.type, bytes: file.bytes,
      credentials: Boolean(req.headers.cookie || req.headers.authorization)});
    if (state.uploadMode !== "201") {
      return redirect(res, `${url}/api/v1/files/${id}/create_success?uuid=${crypto.randomUUID()}`, +state.uploadMode);
    }
    json(res, 201, {id, display_name: file.filename, size: file.bytes.length}, false,
      {Location: `${url}/api/v1/files/${id}?include[]=enhanced_preview_url`});
  }

  const stop = (server) => new Promise((done) => { server.close(() => done()); server.closeAllConnections(); });
  return {url, filesUrl, state, close: async () => { await Promise.all([stop(canvas), stop(files)]); }};
}
