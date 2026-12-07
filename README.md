# RisuAI Compatibility for SillyTavern

A SillyTavern extension that imports RisuAI bots with all their assets and runs
RisuAI's scripting runtime inside SillyTavern: CBS syntax, regex scripts,
trigger scripts (V1, V2 and Lua), the RisuAI lorebook engine, background
embeddings and RisuAI-style HTML/CSS message rendering.

The runtime is not a re-implementation. It is RisuAI's own code (CBS parser,
regex processor, trigger engine, Lua bridge, lorebook engine), ported to plain
JavaScript and running on a compatibility layer that maps RisuAI's data model
onto SillyTavern's characters, chats and variables.

Tested against SillyTavern 1.19.1 and RisuAI `main` (November 2026).

## Install

1. Unzip so that you have a folder named `SillyTavern-RisuCompat` containing `manifest.json`.
2. Move that folder into one of:
   - `SillyTavern/data/default-user/extensions/` (just for your user), or
   - `SillyTavern/public/scripts/extensions/third-party/` (for all users).
3. Restart SillyTavern, or reload the page.
4. Open **Extensions** and expand **RisuAI Compatibility**.

## Importing

Use the **R** button next to SillyTavern's own import button in the character
list, or **Import RisuAI file** in the extension panel. You can also drop files
onto the panel. Supported files:

| File | Becomes |
|---|---|
| `.charx`, `.jpg`/`.jpeg` with CharX inside | SillyTavern character + assets + scripts |
| `.png` cards, including RisuAI `chara-ext-asset` chunks and V3 `ccv3` cards | SillyTavern character + assets + scripts |
| encrypted RisuAI cards (`rcc`) | character (asks for the password if needed) |
| `.json` character cards (V1/V2/V3) | character |
| `.risum`, `*.module.charx`, module/regex/lorebook `.json` | RisuAI module |
| `.risup`, `.risupreset`, RisuAI preset `.json` | Chat Completion preset (+ a module for preset regex/toggles) |

**What gets imported for a character:**
- every embedded asset (images, audio, video, fonts), uploaded to `user/files`
  and de-duplicated by content hash
- emotion images, also registered as **Character Expressions** sprites
- regex scripts, triggers (including Lua), lorebook and lorebook settings,
  default variables, background embedding, toggles and module namespace
- standard card fields (alternate greetings, system prompt, post-history
  instructions, depth prompt, tags, creator notes)

Bots that ask for **low-level access** (network requests, direct LLM calls,
image generation from scripts) show a confirmation. You can change the answer
later in the character section of the panel.

Use SillyTavern's own import button only for normal cards. It doesn't keep a
CharX's `module.risum`, so a RisuAI bot imported that way loses its triggers,
regex scripts and lorebook.

## The RisuAI hub

All of the extension's tools are in one place: tap the round **R** button
that floats over the page. Drag it anywhere on the screen; it stays where you
leave it (separately on each device). The hub has the tools for the current
bot (Toggles, Editor, Portraits, Variables, Lorebook, Translate bot, Bot
assistant, Export, Inspect) and the
general ones (Modules, RisuRealm, Import file, Performance, Clean up, Server
log, Settings). **Modules** opens the module library in its own window (the
same list as in the extension settings). Each module is a card that says
whether it's on here (on in every chat, on for this bot, not on here, or off
everywhere) and what it holds (lorebook entries, regex, triggers and Lua,
images, background, toggles, how many bots use it). Modules in use come
first, and a filter appears when you have more than four. From the card you
switch it off everywhere (**On**), turn it on for **All chats** or **This
bot**, edit it, **export** it as a .risum file (with its images) to share, or
delete it. The **?** button
next to the close button explains what each one does, and the screen button
next to it switches between the desktop and phone/tablet layout for bot UI.

At the bottom of the hub, **Show as** switches between the floating button,
an edge tab (a small tab on the side of the screen that only slides up and
down), both, or neither. **Lock position** stops the button and tab from
moving when you touch them by accident. The wand menu always has one **RisuAI tools** entry
that opens the hub, and **Also list everything in the wand menu** brings back
the separate wand menu items.

## Variables

**Variables** in the RisuAI hub lists the bot's variables in the open chat
(gold, affection, whether a menu is open…) next to the bot's defaults. Change
values, put one back to its default or add one, then press **Save**: it says
how many changes it saved (closing the window with unsaved changes asks whether to leave them).
**Reset all** puts everything back to the defaults. Scripts, the display and SillyTavern's `{{getvar}}` see the
change right away. Handy when a button seems to do nothing: you can see
whether anything changed.

## Portraits

Some bots come with several avatar images (extra "icon" images in a .charx).
**Portraits** in the RisuAI hub shows them; tap one to make it the
character's avatar in SillyTavern. The card itself isn't changed, and the
original avatar is kept, so you can switch back. This also works for bots
imported with earlier versions.

## Browsing RisuRealm

Click the globe button next to the **R** import button, or **RisuRealm** in
the RisuAI hub. Search like on the site, including `tag:romance`. You can sort
by recommended, newest, trending, most downloaded or random, and switch NSFW
on or off. Open a bot to read its description, license and tags, then click
**Import**. Bots download as CharX when the creator uploaded one, so you get
every asset and script, and go through the same importer as local files.

- Downloads that your browser blocks go through SillyTavern's server instead
  (`/api/content/importURL`), as a PNG card with its assets.
- Search requests that your browser blocks need SillyTavern's CORS proxy. Set
  `enableCorsProxy: true` in `config.yaml` and restart.
- Respect each bot's license and RisuRealm's rules
  (<https://realm.risuai.net/help>).

## What runs where

| RisuAI feature | In SillyTavern |
|---|---|
| CBS (`{{getvar}}`, `{{#if}}`, `{{#when}}`, `{{calc}}`, `{{? }}`, arrays/dicts, `{{button}}`, `{{img::}}`/`{{asset::}}`…) | Messages, greetings, background, and every part of the prompt. |
| Regex scripts: `editinput`, `editoutput`, `editprocess`, `editdisplay`, flags, `<order>`, `<cbs>`, `@@emo`, `@@move_top/bottom`, `@@repeat_back`, `@@inject` | `editinput` runs on send, `editoutput` on each reply, `editprocess` while the prompt is built, and `editdisplay` when a message is shown. |
| Trigger scripts V1 and V2 (all effect types) | `input` on send, `start` before each generation, `output` after each reply, `display` while rendering, `manual` from `risu-trigger` buttons. |
| Lua triggers (`onInput`, `onOutput`, `onStart`, `onButtonClick`, `listenEdit`, `getState`/`setState`, `LLM`, `alertInput` …) | Runs on wasmoon, the Lua 5.4 WebAssembly engine RisuAI uses. It is loaded on first use. |
| Chat variables | Stored per chat and mirrored to SillyTavern chat variables, so `/getvar`, `/setvar` and `{{getvar}}` work in both directions. |
| Global variables and toggles | Stored as SillyTavern global variables. Set toggles from **Toggles** in the RisuAI hub. |
| Lorebook with decorators (`@@depth`, `@@role`, `@@position`, `@@probability`, `@@activate_only_after`, `@@exclude_keys`, recursion, token budget…) | RisuAI's engine picks the entries. With Chat Completion they are handed to SillyTavern's World Info, so they go into your preset's World Info slots (or at their `@@depth` and role) and count as World Info in prompt itemization. Your own SillyTavern lorebooks (global, character, chat, persona) work on top as usual; the RisuAI entries are always included and SillyTavern goes through them last, so they don't use up your World Info budget. With Text Completion, or a preset without World Info slots, they are inserted as extension prompts. `{{position::name}}` slots are filled. |
| Background embedding (character + modules) | Drawn behind the chat. Its `<style>` blocks style messages the same way they do in RisuAI. |
| HTML/CSS in messages | markdown-it rendering and DOMPurify sanitizing, using RisuAI's settings. Class names are scoped (`x-risu-*`). Bot CSS can't affect the rest of SillyTavern. |
| Buttons and forms (`risu-btn`, `risu-trigger`, `risu-form`), BGM (`{{bgm::}}`) | Work in chat messages and the background. |
| Modules | Library in the panel. Enable each one for every chat or for the current character. Untick **On** to switch a module off everywhere without opening a chat (handy if a chat with it misbehaves). |
| Trigger "command" effects | Run as STscript (`/send`, `/sendas`, `/cut`, `/setvar` … are compatible). |
| Image generation from triggers/Lua | Uses SillyTavern's Image Generation extension (`/sd`). |

## Viewing and editing RisuAI data

Click the pencil button next to the chat input, or **Editor** in the
RisuAI hub. It's also in **Extensions → RisuAI Compatibility**. Imported
modules have an edit button in the module list. The editor has these tabs:

| Tab | What it shows |
|---|---|
| Overview | Counts, import info, low-level access, and RisuAI-only settings (view screen, additional text…). |
| Card | The card's text fields (description, first message, alternate greetings, system prompt, post-history instructions / global note, depth prompt…). Edits are saved through SillyTavern's own character form. |
| Assets | A preview grid of additional assets and emotion images. You can rename, replace, add or remove them, and copy an asset's `{{img::name}}` tag or URL. |
| Background | The background embedding HTML/CSS. |
| Variables | Default variables, and the current chat's variables (editable). |
| Toggles | The toggle definitions behind the sliders button. |
| Regex | Every regex script: type, find, replace, flags. Searchable and reorderable. |
| Lorebook | Every entry, with keys, content and RisuAI decorators, plus scan settings. |
| Triggers | Lua scripts in a code box. V1/V2 triggers as JSON; invalid JSON blocks saving. |
| Raw JSON | Everything stored for the card. Copy, download, or edit and apply it. |

Characters that weren't imported from RisuAI get an **Add RisuAI scripts /
assets** button, so you can give any card regex, triggers, Lua or assets.

### Prompt size and Prompt Itemization

SillyTavern counts the prompt for **Prompt Itemization** before this
extension finishes it: RisuAI macros, lorebook entries placed through
`{{position}}` slots, post-history instructions and Lua `editRequest` scripts
change it afterwards, sometimes by a lot. SillyTavern's total also leaves out
some prompts it puts into the chat itself, such as lorebook entries at a
depth. The extension measures the prompt as it was sent and corrects that
reply's itemization (Chat Completion) so its total matches, and puts the
prompt as really sent in its raw prompt. The book popup says what the
itemization total was before and after, or why it couldn't be corrected. The book button on the reply
shows the breakdown: how many tokens were sent, how many SillyTavern counted,
what each step added, and which messages changed most. If the sent size
matches what SillyTavern built and your provider still reports more, the
difference comes from somewhere else (for example the provider's own system
prompt or tokenizer).

### Requests per turn

Each message you send is one request to the AI, sent by SillyTavern the usual
way. More requests in a turn come from the bot itself (its Lua scripts calling
`LLM`, `axLLM` or `simpleLLM`, trigger "Run LLM" effects, or a trigger asking
for the reply to be sent again, at most 3 times) or from other SillyTavern
extensions and features (Summarize, Character Expressions set to use the LLM,
image prompts…). The extension only sends requests of its own when you use
the translator or the bot assistant. The book button on a reply lists every
request of that turn and what asked for it (it fills in while the bot's
scripts are still working). While the bot's scripts wait for an answer, a
small **Waiting for the AI** pill at the top of the chat says what asked and
for how long; a failed request shows there for a few seconds. It can be
turned off in the settings.

### Lorebook budget

A bot's lorebook scan depth and token budget come from its own lorebook
settings. When those are empty, the extension settings are used (5 messages
and 800 tokens, RisuAI's defaults). Set the extension's token budget to 0 for
no limit. Entries that didn't fit are shown greyed out in the lorebook popup.

### Which lorebook entries were used

The popup also has a **SillyTavern lorebooks** part: the entries of your own
lorebooks (global, character, chat, persona) that SillyTavern activated for
that reply, where it placed them, and whether each one was found in the
prompt as it was sent. If none were activated, or your Chat Completion
preset has its "World Info (before/after)" prompts switched off (then
SillyTavern sends no entries placed before/after the character, constant ones
included), it says so.

Replies from a RisuAI bot with a lorebook get a book button next to the
message's edit button. It lists the entries that went into that reply's
prompt, where each one was placed and how many tokens it used. It also shows
why each entry activated: the key and the message it matched in, "always
active", or the entry it was pulled in from by recursive scanning. Entries
activated by recursion are nested under that entry. Entries that matched but
didn't fit the token budget are listed greyed out. Tap an entry to see its
full text as written, and below it **Sent to the AI**: the same text after
its macros ran, with `{{roll}}` and `{{random}}` showing what they picked and
variables their values at that moment. Full texts are kept for the latest
reply only (older replies show the start of each entry), so chat files stay
small. **Lorebook** in the RisuAI hub opens the latest one.

The popup also checks the prompt as it was sent to the model. Each entry
says whether it was found in it and in which message, and the bottom line
does the same for the post-history instructions (global note). An entry that
was picked but cut on the way, for length or by another script, shows up in
red.

## Translating a bot

**Translate…** in the character panel (or **RisuAI Translate bot** in the RisuAI
hub) translates a whole RisuAI bot with an LLM into a **new character**. The
original stays as it is. It covers the card text, greetings, lorebook, regex,
triggers (Lua included), background embedding, toggles and default variables.

Bots keep working after translation because:
- Code is hidden from the model: macros, HTML tags, styles, scripts,
  decorators, `$1` references and URLs.
- Words that code compares or matches (regex patterns, trigger conditions,
  variable values, lorebook keys, toggle labels, Lua strings, HTML
  attributes) get **one** translation from a glossary, used everywhere. A
  status-bar regex then still matches what the translated prompt makes the
  model write.
- Variable names stay where they're used as names (`{{getvar::호감도}}`,
  `setChatVar(id, "호감도", …)`, trigger fields, default variables). The same
  word is translated, through the glossary, where it's shown or matched: a
  status line `호감도: 5` becomes `Affection: 5` in the lorebook, the regex and
  the Lua pattern alike. Asset names stay unless you turn that on (see below).
  In Lua only string literals change.

Two **optional** switches go further. Both are riskier because a bot only
keeps working if every place uses the new name:
- **Also translate variable names.** This breaks scripts that build names in
  code (`"stat_" .. i`), and the check flags those.
- **Also translate asset and emotion names.** The prompt, image tags and
  expressions are renamed with them.

**Check** (no model, instant, also runs after translating) looks for things
that would break the bot: patterns that no longer compile, Lua syntax errors,
lost or extra macros, tags and `$1` references, changed `name=value` lines,
leftover untranslated words, text that doesn't use the glossary wording, and
two variables ending up with the same name. **Proofread** asks the model to
review the translation for mistranslations, grammar and inconsistent names.
Each suggestion can be applied or dismissed. **Only show problems** filters the
list down to what needs a look.

Before saving, everything is shown side by side. You can edit any line,
re-translate single items, fix glossary words, or untick items to keep them
as they are. Items where the model broke the hidden code are marked ✗ and keep
their original text until fixed.

The request uses the **Translate** slot under Auxiliary models when it has a
connection profile, otherwise your main connection. Quality depends on the
model. A big bot can take dozens of requests, and the popup shows an
estimate first and time left while it runs. Progress is kept until you
reload the page.

Text goes to the model in a plain numbered format, not JSON, so quotes and
line breaks in long greetings can't break the reply. When a reply is cut off,
loses code markers or is refused, that piece is retried alone, and then in
smaller and smaller halves. In a very long text only the pieces that still
fail stay in the original language, and the item says so.

Each request carries a batch of items (3500 characters by default) plus the
glossary words they use, and 3 requests run at once. Earlier translations
aren't resent, which is why the glossary keeps them consistent. **Speed** in
the popup changes batch size, parallel requests and max reply tokens. The
model matters most: a fast non-thinking model in the Translate slot is many
times quicker than a reasoning model.

### Your own instructions

**Your instructions** in the translator (and the proofreader) is a box for
anything the model should do besides translating or fixing mistakes, for
example "In the first message, refer to {{user}} in the second person (you)"
or "Keep honorifics like -senpai". The model gets them with every request,
together with where each text comes from (so "only in the first message"
works) and which hidden codes are `{{user}}` and `{{char}}`, which it may then
reword; all other code stays untouched. They're kept per bot. Text that's
already translated or proofread isn't redone by itself: use ↻ or Proofread
again for it.

### Proofreading a bot

A bot that's already in your language, or one you translated, can be
proofread instead: **Translate / proofread** in the RisuAI hub offers it when
there's nothing to translate, and the translator has a "Proofread it instead"
link. The model reads the bot's text (description, greetings, lorebook,
status panels, messages in Lua scripts…) and suggests fixes for typos, grammar
and broken formatting; code, names and patterns are left alone. Apply the
fixes you want (or edit the text yourself), then **Save to this bot** or
**Save as a copy**. Closing with unsaved fixes asks first.

## Inspecting buttons

**Inspect** in the RisuAI hub: tap any element of a bot's
message or background, and instead of running, it shows what it's wired to:
- **risu-trigger buttons:** the trigger it calls and whether a manual trigger
  or a Lua function with that name exists (RisuAI calls the Lua function of
  that name too, including functions built in a loop like
  `_G["shop_buy_" .. i]`), with similar names when neither does. It also says
  when the trigger isn't of type "manual", which buttons need.
- **risu-btn buttons:** whether a Lua `onButtonClick` handles it.
- **Labels, links and form fields:** for CSS tab or checkbox tricks, a
  warning when the same id exists in several messages. Only the first copy
  then reacts.
- **Plain buttons** with no RisuAI action, elements covered by something
  else, and `pointer-events: none`.

**Run it and watch** then clicks it for real and lists the errors and warnings
it caused and which variables changed. It also says whether any message's
text changed, whether the element's message was redrawn with different HTML,
which checkboxes or radio buttons (the state that CSS tricks use) were
checked before and after, and which RisuAI Lua functions the script called.
For a button handled by a Lua function, the report shows that function's code. **Ask the bot assistant** hands the report over.

When a script calls `reloadDisplay` or `reloadChat`, the messages are drawn
again from scratch. That also unticks checkboxes and closes `<details>` that
the HTML doesn't open by itself, which is how some bots close shops and menus.

## Bot assistant

**Bot assistant** in the RisuAI hub opens a chat, separate from the
roleplay, with a model that can look into the current bot. It can read its
outline, any part (card, regex, triggers and Lua, lorebook, background,
toggles, variables, and the active modules, including the names of a
module's images) and search it. It also sees the
extension's recent errors and the last inspector report. Ask it why
something doesn't work, or to change something.

The conversation with each bot is kept in a small file among SillyTavern's user files, so it's still there after a reload or an update, and on your other devices; the trash button starts over (and deletes it), and Clean up removes the file of a deleted bot. Changes applied before a reload can still be undone, as long as that part hasn't changed since. While it's working, the send button becomes **Stop**: it ends the request at once (on the main connection SillyTavern's own stop is used, which also stops anything else being generated at that moment). Under its latest answer are quick follow-ups: **Continue**, **Propose a
fix**, **Sum it up**, **Check again** and **Is it the bot?**. When the bot
itself looks fine, the assistant says so after a few lookups and lists where
else the cause could be (this extension, other extensions or themes,
settings, the browser or device) with a quick way to check each, instead of
searching on and on. Changes come as proposals with a before/after diff. A proposal still applies when the model copied the text slightly differently (Windows line breaks in a lorebook entry, JSON escapes, different spacing), as long as the place to change is unique. Nothing changes until
you press **Apply**, and every applied change has **Undo**. Modules are
shared between bots, so a module edit says who else uses it (for example
"on for all chats" or "used by 3 bots") before you apply it. It uses the **Bot
assistant** slot under Auxiliary models, or your main connection. The
It reads code rather than running it, so pair it with the inspector's "Run
it and watch". The **minimize** button next to ✕ shrinks the panel to its
header bar (at the bottom of the screen on phones), which says "working…"
while a request runs and "reply ready" when it's done; tap the bar to bring
the panel back.

For big jobs (redoing a bot's UI, say), the **parts button** (layers icon,
next to Send) attaches parts of the bot to your next question: tick the
background, the regex scripts, triggers or lorebook entries involved (there's
a filter). They go in with the question in full, so the assistant starts on
them right away instead of spending requests reading them; parts that don't
fit your context budget are left for it to read. A bigger context budget also
makes each read return more text at once (fewer rounds).

Each lookup the assistant makes is a separate request, so one answer can
take several (up to 8). Under each answer it says how many requests it took
and about how many tokens were sent. If your provider counts requests (a
daily quota), set **Requests per question** (sliders button) to 2 or 3: the
assistant is then told to ask for everything it needs in one go, and its
last round is told to answer. An answer that hit the limit says so; "Continue"
lets it look further. An empty reply can still take one extra try.

The sliders button in the panel's header sets the **context budget** (how
much conversation and bot text goes into each request: Small, Normal, Large or
a custom number of tokens, estimated) and the **reply length** in tokens
(8000 by default). Thinking models spend the reply length on their thinking
too, so raise it if replies come back empty. Long lorebooks are listed a page at a time,
searches return a limited number of hits, and older lookups are dropped first.
If a request fails, the error shows how big it was. **Retry with a smaller
request** sends less. When the provider answers with an empty reply or an
error, the error also says what it sent back (for example its
`finish_reason`, a safety block, or how many tokens it used), and the raw
reply can be opened under the error. Some thinking models (Gemini especially)
sometimes send only their thinking and no reply text; the assistant then asks
again, and a second time with a reminder to write the reply out, before it
gives up. A bare "Internal Server Error" usually means the provider
or proxy refused the request: it was too big for it, or a content filter
objected to the bot text. "No message generated" means the reply came back
empty: often a thinking model used its whole reply length on thinking, so
**Retry with more room to answer** asks for a longer reply. The copy button in the header copies the
conversation, so you can share it when asking for help.

The inspector's **Copy report** also works when SillyTavern is opened over
plain http (for example on a phone on your home network). If the browser
still blocks copying, the report text opens under the buttons, ready to
select.

## Image tags for SillyTavern bots

Some SillyTavern bots (not RisuAI ones) list their pictures in lorebook
entries as `Tags: …` lines with a link under each, often thousands of tokens
per character. **Image tags** (RisuAI hub, This bot) finds those lists in the
bot's lorebooks and replaces each with a short one: the character, the
available tag sets and an example such as `<img src="kita.excited.very_happy">`.
Lines like `step 1`, `stage 2` with a link under them belong to the `Tags:`
line above them, and numbered ones become a **sequence**
(`kita.dancing.step.1` … `.4`, listed once as `dancing.step.1-4`; the
image instructions explain the range once instead of every list); so do links in a row
with the same tags. A link line can be a bare link or `<img src="link">`, also when it's broken
(`<im src=…`, `scr=`, a missing `<` or `>`, extra attributes, or the link on
the Tags line itself). Picture links in an unusual spot aren't skipped: they're
**guessed** (tags from the nearest Tags line above, or the text next to them),
marked "guessed" in the list of entries and the comparison, and always go to
the AI review to be checked. Links that don't look like pictures (no picture
ending, not a picture host, not in an img tag) are left as they are and
counted. Entries found only by guessing aren't ticked to start with.
**Bracketed groups** like `[` / `X Series` / `Base Image` / link / `Part 2`
/ link … / `]` are one group: the title becomes the tags (with the
character's name in front), the base (or unlabelled) picture is number 1 and
the parts follow, so the list reads `x_series.part.1-4`; with `Tags:` lines
inside (the base picture's full tags, then `Tags: part 2` …), the base tags
carry over to the parts. The brackets and the title go with the pictures. A group with videos, macros or other links inside
is left alone.
**Macros and videos stay**: a line with a `{{macro}}` in it keeps its macro
exactly; only picture links inside it become names, so
`{{random::link::link::link}}` becomes `{{random::kita.happy::kita.happy_2::kita.happy_3}}`
(also inside `<img src="{{random::…}}">`). Their tags come from the text on
the same line or the nearest Tags line above, they're marked "guessed" so the
AI review names them (it sees each one as `[#N]` inside the macro), and they
go into the picture list but not into the written list, since the macro
already picks one. Video links (`.mp4`, `.webm`, YouTube …,
`<video>`/`<iframe>`) stay exactly as they are, with the lines around them. Pictures inside `{{#if}} … {{/if}}` or another block keep their place:
a macro or markup line between pictures starts a separate list there.
**Notes on when to use a picture stay with it**: in the
Tags line (`Tags: Kita, angry (use when she's furious)` or `… — only at
night`), on lines between the Tags line and its link, or on lines right
between two pictures (they go with the picture before them, or the next one
if they end with ":"). The list then reads `angry — use when she's furious`.
Markup around a list (`<kita_images>` … `</kita_images>`) stays where it is.
When a reply contains such a tag, the extension shows
the picture. The AI
doesn't have to get it exactly right: reordered or missing tags pick the
picture with the most tags in common, and a slightly misspelled character
name still finds that character.

**AI review** (optional, before saving): the bot assistant's connection gets
each chosen entry with its links replaced by numbers (#1, #2 …) and the
automatic names, checks them and groups sequences. Names have to be
descriptive enough for the AI playing the bot to pick the right picture from
the story (expression, action, outfit, place, who else is there), so it keeps
every telling word of the Tags lines and never makes a name vaguer than the
automatic one. **Your wishes for the names** (a box in the convert window,
kept for next time) go into its instructions too. It can ask you
up to three questions where it's unsure. Its questions name the pictures by their tags (each #number is followed by the picture's Tags line), and the question window shows the entry's pictures as thumbnails with the ones it asks about highlighted, plus the entry's text. You're asked once per entry; if it asks again, it decides itself. Your
answers are **reused**: while a question is open the review pauses (nothing new
is sent), and every later request gets your answers so far, so a question you
answered for one character isn't asked again for the next ones; the AI only
asks if your earlier answers don't settle it. The comparison ends with a
**Notes** section listing the entries where it applied an earlier answer. You then compare the original, the
automatic list and the AI's list for each entry and pick one. Under each
entry there's an **Ask the AI** box: write what you want changed (“the bath
pictures are one sequence”, “use blush, not blushing”) and the AI redoes just
that entry; ask as many times as you like before converting. The rewritten
image instructions have the same box. **Review converted entries** (in the
Image tags window) goes over entries you've already converted: pick some or
all (select shown / clear shown), and by default the AI first redoes all their
names (with your wishes, e.g. "make the tags more descriptive"). It works in
batches like the conversion (25 entries by default): each batch is redone,
compared and saved before the next, so a crash or reload only loses the batch
it was on, and the notice after a reload says where it stopped.
You see their names as they are now next to the AI's, can still ask for
changes per entry, and **Save** writes them into the same copies (the
switched-off originals stay as they are). By default only
entries with sequences or doubles are reviewed, which keeps the tokens down;
plain emotion lists convert automatically. To go faster, several entries go
in one request (any number from 1 to 100; 5 by default) and several requests run at once (1 to 4); the
AI only lists the names it changes. Stopping keeps what's reviewed so far;
the rest keep their automatic names.

You **choose the entries** first: a searchable list of every entry with a
picture list (select all shown / clear shown, with the picture and token
counts of what's chosen), so a bot with thousands of entries can be done in
parts. Entries in a format the detection doesn't know can be added by hand
(**Not found automatically? Pick other entries**: it lists every other
switched-on entry with links, most picture links first, with filters for
"only entries with links" and "only picture links", a search, **Select shown**
/ **Clear shown**, and **Show** to read an entry right there with its links
highlighted, so you don't need the lorebook open; the list scrolls and shows
200 at a time with **Show more** / **Show all**, and Select shown takes every
match, also the ones further down). In a picked entry every
link counts as a picture, and its tags come from the text next to it (on the
same line, a markdown/HTML alt text, or a short line just above); the
character name comes from the entry's name. Those entries always get the AI
review (unless it's off) and show in the comparison before anything is saved.
The window opens even when nothing was detected. The same window has an
**Image instructions** picker: suggestions for
the entry that tells the AI how to show pictures, plus a search over all
entries. The AI rewrites the chosen instructions for the new tags (keeping
everything else, macros included) and you compare and can edit the result;
or tick “Add a short instruction entry” for a ready-made always-on one.

**Convert in batches** (10, 25, 50 or 100 entries, or everything at once;
25 by default): each batch is reviewed, compared and saved before the next
one starts, so a crash or reload only loses the batch it was on, and less is
kept in memory. Your answers to the AI's questions carry over to later
batches. Cancelling a batch's comparison stops there; the batches before it
stay saved, and **Find picture lists** later shows only what's left. Big
lorebooks are saved in small pieces rather than as one huge text, and if the
page reloads in the middle, the extension says at which step it stopped.

Nothing else about the bot changes: SillyTavern formats its messages and
runs its macros as before. **Originals are never written over:** each
converted entry is a copy (“… (image tags)”) placed in the same lorebook with
the new text, and the original entry is switched off. **Restore original
lorebook** removes the copies and switches the originals back on. The pictures can be downloaded to your
SillyTavern server (off by default; they keep working if the links die). It
runs after the conversion is saved, one picture at a time, saving its progress
as it goes, so very big (4k) pictures don't fill a tablet's memory and a crash
or **Stop** keeps what's done. Without it the pictures stay links, and packs
carry them as links too. If a site doesn't allow downloading, turn on `enableCorsProxy` in SillyTavern's config.yaml
and use **Download linked pictures**. Links that stay links follow
SillyTavern's external media setting.

Progress (AI review, downloads, packing) shows in a small pill under the top
bar, like the "waiting for the AI" one, behind any open window. Its ✕ asks
"Stop now?" first, so a stray tap doesn't cancel the review.

**Find duplicates** looks for the same picture listed twice for a
character: the same link, the same file under another link, or (by a small
picture fingerprint) the same picture saved at another size or quality.
**Quick** checks pictures with the same tags (`kita.excited` and
`kita.excited_2`, or a sequence's `.1` and `.2`); **Everything** checks every
picture against the others of its character. Pictures are fetched one at a
time and their fingerprints are remembered, so a second run is quick. You see
each group as small thumbnails and choose: **Merge** keeps the one you pick in
the entry's list (sure matches are ticked, "probably the same" ones aren't),
and the other names keep showing the same picture, so chats that used them
still work. Only the "(image tags)" copies change.

**Convert links in this chat** swaps links to the bot's pictures that are
already in the open chat (messages and swipes) for their image tags:
`![](link)` and bare links become `<img src="name">`, and links inside HTML or
CSS (`src="…"`, `style="background: url(…)"`, `<style>` blocks) just get the
name, so styled pictures keep their layout. Links in `href` stay links. Each
changed message keeps its original text, and **Undo chat links** puts it back.
Names inside CSS are shown as the picture too (`url(kita.happy)` in a style
attribute or a `<style>` block); only image names count there, so a bot's own
`url(bg.png)` is left alone.

**Export pack** saves only the conversion: which entries were converted,
the picture names (your AI-review choices, merged duplicates, clean-ups),
the image instructions and the pictures. It doesn't carry your lorebooks, so
your own edits to the bot don't travel. A converted copy you deleted isn't in
the pack (that entry stays as it is on the other bot); a copy whose original
you deleted goes in as it is and lands on the same entry of the other bot. **Import pack** (pick the .zip, or the
manifest.json and pictures of an unzipped pack; if the bot's lorebook has
another name there, like "Bot (1)", the linked lorebook holding its entries is
used) redoes the conversion on the open bot's own entries in seconds, without
the AI: copies are made and
the originals switched off as usual. A report lists entries that differ from
the ones the pack was made from (this bot's text is used; new pictures get
automatic names) and entries it couldn't find. So to get a clean bot without
converting again: Export pack, reinstall the bot fresh (delete the old one and
its lorebook first), then Import pack on it.

**Picture names and links** lists every picture name of the bot (a heading
per character, 200 at a time with Show more / Show all, and a search over
names, tags, notes and links) with the link it shows: the file on your
server and the original link for downloaded ones, which name a merged
duplicate shares its picture with, and its note. **Show previews** (on by
default, remembered) puts a thumbnail next to every name; only the ones on
or near the screen are loaded, and they're let go again when you scroll far
away, so long lists of big pictures stay light. Tap one to make it bigger.
With previews off, **Preview** loads a single one. **Copy** copies the link.
**Rename** changes a picture's name (its tags) by hand: the name is tidied
into the usual shape (`Kita . Happy Beach` → `kita.happy_beach`), a name
another picture has is refused, and the converted entry it's in is updated.
The old name keeps showing the picture, so older messages that used it still
work.
Long names wrap, so nothing needs scrolling sideways.

**Check against the originals** compares every converted copy with its
original: picture links of the original that aren't in the copy's list,
picture links still left in the copy, list lines that don't match the picture
list, lines, `{{macros}}` and video links of the original that are missing
from the copy, entries the current version would convert differently (better
detection since they were converted), and switched-on entries with picture
links that weren't converted. It also flags empty groups left over in a
copy (`[` / `Title` / `]` around nothing); **Check with the AI** (with "Only
entries the automatic check flagged") removes them and puts the group's name
into its pictures' names.
For each entry you choose **Rebuild** or **Fine as it is** (or leave both
unticked to decide later), with "All fine as they are" / "Rebuild all"; entries
marked fine, entries in "Not converted" you chose to leave unconverted, and
fixes you saved in Check with the AI aren't asked about again until their
original or their copy changes ("Show them too" lists them anyway).
**Rebuild** makes the affected copies again from their originals with
the current detection: your names stay, missing pictures are added with
automatic names, clean-ups stay.

**Check with the AI** goes further: the AI reads each converted entry next to
its original (and the link behind every name) and looks for anything lost,
broken or misnamed: instructions or notes, `{{macros}}`, markup, videos,
pictures missing from the list, names that don't fit their picture. Pick the
entries (search, select shown, or only the ones the automatic check flagged),
optionally tell it what to look out for, and it works in batches. For each
entry that needs it you see what it found, the entry now, and its fix (which
you can edit), and choose which fixes to save. Renamed and added pictures go
into the picture list. Entries it fixed are marked, so later automatic
rebuilds (Clean up, Find duplicates, Rebuild) leave them as they are; Review
converted entries only swaps renamed names in them; packs carry them as they
are.

**Clean up converted entries** sets how the lists look (the sequence note,
the full header line, the Example line; this applies to all converted
entries) and, optionally, lets the AI find lines that are no longer needed in
the entries you pick (search, select shown / clear shown), in batches with
its own entries-per-request number, each batch confirmed and saved before the
next. A reply it can't read is asked for again, then named in the
confirmation (instead of skipping the entry), and lines it names that can't
be removed are listed too. It reads each copy as it really is (with its list
lines hidden from the AI, so they can't be removed) and removes the lines
straight from it; leftovers of the old lists like a lone `[` / `]` and a group
title between them are among what it looks for. What it looks for: text about the old links, leftovers of the
old list, repeats of the image instructions. It's told to keep all lore,
character information and instructions on when to use pictures; markup
(`<tags>`) and `{{macros}}` are never removed, whatever it says (and come back
if an older clean-up removed them). It only sees whole lines outside the
picture list, each suggested line comes with its reason, and you confirm
each one before anything changes. It also
checks that the image instructions explain what the lists no longer say (like
what `1-4` means) and suggests an addition. Removed lines stay removed when
entries are rebuilt later (Review converted entries, Find duplicates), and
"Put back the lines removed by earlier clean-ups" undoes them.

## RisuAI on/off for a bot

**RisuAI on/off** (in the hub) says whether the open bot is treated as a
RisuAI bot and why: RisuAI data on its card, a module switched on for it, or
"Also apply to non-RisuAI characters". **Turn RisuAI off for this bot** has it
handled like any SillyTavern bot (no RisuAI rendering, scripts, lorebook
engine or modules for it, even with "apply to all"); its RisuAI data is moved
aside on the card, not deleted, so **Turn RisuAI back on** brings it back.
Card text, lorebook and chats aren't changed either way.

A SillyTavern bot no longer counts as a RisuAI bot just because a module was
switched on "for this bot", the RisuAI editor was saved without RisuAI changes,
or a module's script changed its lorebook: only real RisuAI data (imported from
RisuAI, or scripts, assets, a RisuAI lorebook … added in the editor) makes it
one. Such data travels with the card when SillyTavern exports it, so a bot
that came from someone else's SillyTavern can carry it; turning RisuAI off for
it fixes that.

## Exporting a bot

**Export** in the RisuAI hub saves the open bot as a RisuAI **.charx** file,
with everything it has here: your edits and translations, card text and
greetings, lorebook, regex scripts, triggers and Lua, background, default
variables, toggles, images, emotions and extra portraits. It's laid out the
way RisuAI exports bots (card.json, module.risum and an assets folder), so it
opens in RisuAI and can be imported again here. Share a translated or
modified bot this way. Modules the bot uses and chats aren't included
(export modules from their own files). Images that can't be read any more
are left out, and the export says which.

**As a module (.risum)**, the other choice in the same window, works like
RisuAI's "Convert to Module": the bot's lorebook, regex scripts, triggers and
Lua, background, assets, toggles and low-level access become a module to use
with other bots. Like RisuAI, its description, first messages and
post-history instructions can go in too, as `@@indicator` lorebook entries
(RisuAI uses them in place of the other bot's own). Download the file, and/or
add it to your modules here (that copy leaves those entries out; switch it on
for other bots, not the one it came from, or its scripts would run twice).

## Deleting bots

Deleting a character in SillyTavern removes its card, which holds the
lorebook, scripts, background and settings, and optionally its chats. The
asset files the extension uploaded (`user/files/risu_….png` and similar) and
expression images stay. After you delete a RisuAI bot, the extension lists
what it left behind and asks before deleting anything. **Clean up unused
files** in the settings does the same at any time, including for bots
deleted before this feature existed.

Asset files are named after their content, so two bots with the same image
share one file. Only files no remaining character or module uses are
offered, and nothing is offered while a card can't be read. Expressions are
only offered for folders whose character no longer exists.

> **SillyTavern's Data Maid** lists every RisuAI asset as a "loose file",
> even for bots you still have, because it only checks chats and the Data
> Bank. Don't delete `risu_…` files there. Use the extension's cleanup instead.

## When a bot is slow

A small "RisuAI: loading chat…" indicator appears at the top while a RisuAI
chat opens or renders. It stays until the page responds to taps again, even
when the remaining slowness isn't the extension's. It can be turned off in the
settings.

**Performance** in the RisuAI hub (also at the end of Diagnostics) shows
where the time went since the chat was opened. It lists frozen frames by who
caused them: RisuCompat, SillyTavern, another extension, or the browser laying
out the page. It also shows how long each RisuCompat step took: rendering
messages and the background, triggers and Lua. Include it when reporting a
slow bot. Chrome and Edge, including on Android, attribute frozen frames;
other browsers (Safari) only count them. The report also times one full
page update with and without the bot's CSS and content, and counts CSS
features that are slow to draw (blur, backdrop filters, `:has()`, endless
animations…), which tells whether the browser's drawing is the bottleneck.

Some bots put every scenario and language into one huge greeting (hundreds
of thousands of characters) and show only one part through macros and
variables. SillyTavern would format the whole text (markdown, macros,
sanitizing) before the extension draws the part that's shown, which can take
very long on a phone. Some bots also contain text that SillyTavern's
formatting takes minutes on in Safari (iPad, iPhone, Mac), even when it
isn't long. For RisuAI bots, every bot message is given a tiny placeholder
for SillyTavern to format instead, while the extension renders the real text. The placeholder is only in memory and never
saved, so the chat file is unchanged. This works when an existing chat is
opened; the very first opening of a new chat is still formatted in full once.

### Prompt Itemization (long chats freezing in Safari)

SillyTavern keeps a Prompt Itemization entry for every reply in the
browser's own storage, each with several full copies of the prompt. With
big prompts (RisuAI bots with long cards and lorebooks) that's many MB per
chat, read when the chat opens and written again on every save: about 1.5 s
in Chrome, but minutes in Safari on iPhone and iPad. For RisuAI bots the
extension now keeps the full itemization only for the **last 2 replies**;
older ones keep their token counts (their totals still add up) but not the
prompt texts. Each browser keeps its own copy, so the first time a chat
opens after updating it may still be slow once on that device; after that
it's small. The Performance report shows how big it is. Turn this off in
the settings to keep everything. It only changes what Prompt Itemization can
show for older replies (their totals stay, but their lorebook and other
parts are counted under the prompt, and the full text isn't viewable); what's
sent to the AI and how many tokens it uses don't change. Normal bots the
extension works on (with a RisuAI module on, or "apply to non-RisuAI
characters") keep their full itemization, unless you turn on the second
switch under it.

SillyTavern's **token count cache** lives in the same browser storage, covers
every chat and never shrinks; it's read when the page loads and rewritten on
every save, which can also take minutes in Safari once it's big. **Clear
browser caches…** in the Performance window removes both (token cache and
all chats' itemization) and reloads the page; chats, characters and settings
are on the server and stay. Long freezes in the report now also name the
SillyTavern events right after them (and RisuCompat's own steps), so you can
tell which part of SillyTavern's work the freeze was in.

**Find the slow part…** (also in the Performance window) times the pieces of
work SillyTavern does to build a prompt for the open chat, one at a time:
its own regex scripts over the chat, the card's macros, macros over every
message, and one whole prompt build (a dry run, like the one SillyTavern
does right after a chat opens; nothing is sent). It also lists the chat's
and card's text sizes, the events inside the build and the longest stretch
between them, the slowest of SillyTavern's own regex scripts (name, whether it's
global, the character's or the preset's, its pattern, and the message size it
choked on) and the biggest kinds of message extras. For freezes Safari can't
attribute.

### When the page stops responding

A page that froze can't show a report, so the extension notes each step
while it runs: opening the chat, rendering a message, drawing the
background, getting a reply ready (start triggers, regex scripts, the
lorebook), handling the reply, or a button's script. If the page is reloaded
or closed while a step is still running (because it froze), the note is still
there next time. The extension then **pauses RisuAI for that bot** before
SillyTavern reopens its chat, so the chat opens normally, and says what it was
doing, for which bot and with which modules on. Its messages show as plain
text and its scripts don't run until you choose **Turn back on** in the
popup, in the RisuAI hub or in the extension settings. **Copy details** puts
the note on the clipboard for a bug report. Leaving the page normally, or
switching to another app, isn't counted as a freeze.

Safari can't tell who froze a frame, so the Performance report now labels
each long freeze itself: *while RisuCompat was* doing a step (and whether its
own work took that time, or it was only waiting for SillyTavern), *right after
RisuCompat put* a message or the background on the page (the browser
applying its CSS and layout), or *outside RisuCompat steps* (SillyTavern,
another extension or the browser). Time with the tab in the background is no
longer counted as frozen. For freezes outside RisuCompat it adds clues: a
synchronous request the page was locked waiting for (and its address), the
SillyTavern event being handled, requests still pending, or the last
SillyTavern event before the freeze. The report also lists **slow calls** since
the page loaded (anything over 0.15 s): SillyTavern event handlers (with the
extension file that added them when it can be seen), SillyTavern's macro
engine, its markdown and sanitizing, JSON, timers and animation frames, so a
freeze can be pinned to the code that caused it even in Safari. The module line also lists each module's lorebook
entries, background, assets and total size.

Lorebooks with thousands of entries (often modules) are read much faster
than before, with the same results: what each entry is matched against is
prepared once instead of again for every entry, and the token counts of the
activated entries are requested together after the scan instead of one by
one. The scan also lets the page respond while it runs.

## Auxiliary models

RisuAI can send background jobs to a cheaper or faster model than the chat.
Here you pick one with SillyTavern's **Connection Manager**: save a
connection profile, then choose it under **Auxiliary models** in the
extension panel. You can set one default and override it for each job:

| Job | Used by |
|---|---|
| Sub-model | V2 "Run LLM" effects set to sub-model, `axLLM(..., {mode="submodel"})` |
| Other | Lua `axLLM(...)` (its default mode) |
| Emotion / Memory / Translate | `axLLM` with that mode |

Chat replies, Lua `LLM()` / `simpleLLM()` and "Run LLM" effects set to the
main model use your current connection. Aux requests never switch it. A
failed (or empty) aux request can be tried again on the aux model first:
**Retries on the aux model before falling back** (0 by default; each retry
waits a little longer: 1, 2, 4… seconds). If it still fails, it's sent to the
current connection, unless you turn that off. The "Waiting for the AI" pill
shows the retries and the fallback. Script model calls only run for bots you allowed low-level access.

## Offline use

markdown-it and KaTeX are bundled in `vendor/`. The Lua engine (wasmoon) is
fetched from jsDelivr the first time a bot uses Lua. To run Lua bots offline,
copy `dist/index.js` and `dist/glue.wasm` from the
[`wasmoon@1.16.0`](https://www.npmjs.com/package/wasmoon) npm package into
`vendor/wasmoon/`.

## Known differences from RisuAI

- **Global note / post-history instructions.** A character's RisuAI global
  note is its Post-History Instructions. Converted presets map RisuAI's
  "Global Note" item to SillyTavern's Post-History Instructions prompt. If
  your preset has no enabled Post-History Instructions prompt, the extension
  appends the character's instructions at the end of the prompt, like RisuAI
  would, as long as "Prefer Char. Instructions" is on. Diagnostics shows what
  happened in the last prompt. Text appended this way isn't counted in prompt
  itemization.
- **Prompt layout comes from SillyTavern.** Your SillyTavern preset decides the
  order of the prompt. RisuAI presets are converted to a Chat Completion preset
  on import, but items with an inner format, the memory item and author's-note
  slots have no SillyTavern equivalent.
- **Lua `editRequest`** runs on Chat Completion prompts only. With Text
  Completion APIs, CBS and lorebook still work, but `editRequest` listeners are
  skipped.
- **Group chats** are not processed yet.
- **Python triggers**, **HypaMemory/SupaMemory** and **RisuAI's custom GUI
  screens** are not supported.
- Only one auxiliary model per job; RisuAI's fallback-model lists aren't supported.
- RisuAI's embedding-based features use simple text similarity: fuzzy asset
  matching, the `checkSimilarity` effect and Lua `similarity`.
- Lua `request()` is limited by browser CORS. It falls back to SillyTavern's
  `/proxy/`, which you have to enable in `config.yaml`.
- Messages are rendered by RisuAI's pipeline after SillyTavern renders them.
  SillyTavern's own Regex extension still runs first. Avoid running the same
  script in both.
- **Messages render as they come into view.** Like RisuAI, which only shows
  the last 30 messages, the extension renders the messages on screen (plus a
  margin) and renders older ones as you scroll up. A message is only rendered
  again when its text, the chat variables or the card change. A floating UI
  placed inside an old message, rather than in the background embedding,
  only appears once that message has been scrolled near.

## Floating bot UI on phones

Bot UI that floats over the chat (`position: fixed`) normally covers the whole
window, so it can end up behind SillyTavern's top bar, its input bar or the
browser's toolbars. Switch the hub to the **phone/tablet layout** with the screen button next to
**?** (each device remembers its choice; desktop is the default). Floating bot
UI is then placed inside the chat column, and CSS sizes in `vh` mean the
height of the chat area, so a full-screen shop or menu fits between the top
bar and the input bar. In the desktop layout `vh` means the visible part of
the screen. **Fit bot UI to the screen** in the settings turns both off.

## Server log

**Server log** in the RisuAI hub shows what SillyTavern printed in its
terminal (provider errors, failed requests…), so you can check an error from
your phone. It updates every 2 seconds and has an "Only errors and warnings"
filter and a Copy button. The bot assistant's error message has a
**Server log** button too.

Reading the terminal needs a small SillyTavern **server plugin** that comes
with this extension:

1. In the extension's folder (`SillyTavern/data/<user>/extensions/SillyTavern-RisuCompat`,
   or `SillyTavern/public/scripts/extensions/third-party/SillyTavern-RisuCompat`
   when installed for all users), copy the `server-plugin/risucompat-logs`
   folder into `SillyTavern/plugins/`.
2. In `SillyTavern/config.yaml`, set `enableServerPlugins: true`.
3. Restart SillyTavern.

Server plugins run with the same access as SillyTavern itself; this one only
keeps the last 3000 lines SillyTavern printed (in memory, nothing is saved),
and in multi-user setups only admins can read them. Without the plugin, the
Server log still lists the failed requests as the browser saw them, with the
error each one got back.

## Settings

All features can be switched off one by one in the panel (rendering, triggers,
Lua, lorebook engine, background, sprite registration and expression sync).
**Also apply to non-RisuAI characters** runs CBS, global modules and rendering
for every character.

## Licensing

This extension is AGPL-3.0, the same license as SillyTavern. It contains code
ported from [RisuAI](https://github.com/kwaroran/Risuai) (GPL-3.0), RisuAI's
rpack map (MIT/AGPL), the decorator parser from `@risuai/ccardlib` (MIT),
`json.lua` by rxi (MIT), and bundled markdown-it and KaTeX (MIT).

`tools/port.mjs` regenerates the files in `risu/` from a RisuAI checkout:
`node tools/port.mjs <Risuai>/src/ts .`
