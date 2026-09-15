# Changelog

## [0.2.2] — 2026-09-15

### Added
- `moodle_download_file` now takes an optional `offset` parameter and paginates text responses (~6000 chars per call) instead of hard-truncating: a response that hits the limit tells you how many characters remain and what `offset` to pass next, so long readings can be read across multiple calls.

### Fixed
- `offset` uses `z.coerce.number()` instead of a strict `z.number()`: some MCP clients send optional numeric arguments as JSON strings, which a strict number type rejected outright.
- Extracted text is now sanitized to strip control characters (a raw NUL byte from a misdecoded PDF font glyph was reproducibly breaking JSON parsing partway through the response on the client side — not a size issue, a specific corrupt byte).

## [0.2.1] — 2026-09-15

### Fixed
- `moodle_download_file` was returning malformed content for every non-plain-text file (PDF, DOCX, PPTX, images): the `type: "resource"` embedded-blob content block was being corrupted somewhere between the Worker and the MCP client (blob silently dropped, `_meta` nulled), regardless of file size. Replaced binary blob embedding with:
  - Real text extraction for PDFs (inflates FlateDecode content streams and scrapes `Tj`/`TJ` text operators) — works for ordinary text-based PDFs, not scanned/image-only ones.
  - `type: "image"` content blocks for images instead of generic `resource` blobs.
  - A clear error (instead of a broken response) for any other binary type, since there's currently no reliable way to hand back raw bytes through this connector.
- Removed a dead, unused synchronous `extractOfficeText` helper left over from the DOCX/PPTX extraction work (only the async version was ever called).

## [0.1.0] — 2026-04-15

### Added

**Tools (13 total)**
- `moodle_get_site_info` — school name, Moodle version, enabled API status
- `moodle_list_courses` — all enrolled courses
- `moodle_get_course` — sections and activities
- `moodle_list_resources` — files and links grouped by course section
- `moodle_list_assignments` — assignments with due dates, grouped by section
- `moodle_get_assignment` — submission status and grade feedback
- `moodle_get_grades` — full grade report with category grouping
- `moodle_get_calendar_events` — upcoming events with optional course filter
- `moodle_list_quizzes` — quizzes with time limits and open/close dates
- `moodle_get_quiz_attempts` — past attempt history and grades
- `moodle_list_forums` — forum activities grouped by section
- `moodle_get_forum_discussions` — recent discussions with reply counts
- `moodle_get_notifications` — recent notifications with unread indicator

**MCP Resources**
- Course files exposed as MCP resources at `moodle://courses/{courseId}/files/{encodedUrl}`
- PDFs and text files readable directly by Claude
- Enables AI-powered document synthesis

**MCP Prompts**
- `summarize-course` — structured course summary
- `whats-due` — prioritized upcoming deadlines
- `build-study-notes` — builds a linked Obsidian vault from course materials
- `exam-prep` — study guide based on grades and quiz results
- `search-notes` — natural language search across course files

**Infrastructure**
- Token auth + username/password auth
- Graceful degradation: tools return helpful messages instead of crashing when a school's Moodle doesn't expose an API
- `supports()` helper on `MoodleClient` for capability detection
- Natural section grouping in all listing tools (preserves professor's structure)
