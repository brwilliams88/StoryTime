<p align="center">
  <img src="assets/icons/icon-192.png" width="112" height="112" alt="StoryTime app icon">
</p>

<h1 align="center">StoryTime</h1>

<p align="center">
  Illustrated bedtime stories made to order, starring your own kids.<br>
  A family project by Blair Williams, built with Claude.
</p>

<p align="center">
  <a href="https://brwilliams88.github.io/StoryTime/">Open the app</a> ·
  <a href="CHANGELOG.txt">Release notes</a> ·
  <a href="https://github.com/brwilliams88/StoryTime/releases">Releases</a>
</p>

<p align="center">
  <img src="docs/readme/reader-spread.jpg" width="820" alt="A page from a StoryTime book: a watercolor picture of a boy and a smiling yellow ball planning a snow fort, with the story text beside it">
</p>

---

## What it is

StoryTime is an installable web app for iPhone, iPad and laptop. You pick a few characters (your kids, their stuffies, a villain they invented), say what the story should be about, choose an art style, and about a minute later you are turning the pages of a picture book that did not exist before. Finished books live on a wooden bookshelf, sync across the family's devices, and can be shared with a link, printed as a staple-bound mini-book, or turned into coloring pages.

It was built for bedtime: quick to start, calm to read, and different every night.

<p align="center">
  <img src="docs/readme/bookshelf.jpg" width="340" alt="A corner of the StoryTime library: a wooden bookshelf with a New Story book and a finished picture book"><br>
  <sub>The library is a bookshelf. New Story is always the first book on it.</sub>
</p>

## How a book gets made

```mermaid
flowchart LR
  A[Create form<br>characters, idea, style] --> B[Storyteller<br>GPT-6.2 Sol]
  B -- style + cover scene<br>a few seconds in --> C[Cover<br>GPT Image 2.6 Flare]
  C -- 256px copy<br>as the anchor --> D[Pages, 4 at a time]
  B -- each page as it is written --> D
  B -- finished story --> E[Book opens]
  D --> E
  E --> F[Quiz, last pages and gallery<br>finish while you read]
```

1. **The story streams in.** The storyteller writes the whole book as one structured reply: title, blurb, art direction, a cast list for recurring side characters, then each page with its text, a picture brief and a one line continuity note (who is wearing what, what they are carrying, where and when).
2. **Drawing starts before the writing ends.** As soon as the art style and cover scene arrive, the real cover is drawn. A small copy of it becomes the visual anchor for every page, which is what keeps faces, outfits and palette consistent through the book.
3. **Each page is briefed, then drawn.** A fast helper model turns the storyteller's brief into a full illustration prompt with a camera angle different from the page before. The prompt only describes the characters who are actually in that scene, so nobody wanders into pictures they do not belong in.
4. **The book opens** when the story is complete and the cover and first pages are ready. The remaining pages, the quiz and the gallery thumbnails finish in the background.

<table>
  <tr>
    <td width="38%"><img src="docs/readme/reader-cover.jpg" alt="The cover of the book on an iPad"></td>
    <td width="38%"><img src="docs/readme/reader-night.jpg" alt="The same book with night reading turned on, dimmed and warm"></td>
    <td width="12%"><img src="docs/readme/phone-cover.jpg" alt="The cover on a phone"></td>
    <td width="12%"><img src="docs/readme/phone-page.jpg" alt="A story page on a phone, picture above and text below"></td>
  </tr>
  <tr>
    <td align="center"><sub>Every book opens on its cover</sub></td>
    <td align="center"><sub>Night reading for a dark room</sub></td>
    <td align="center" colspan="2"><sub>The same book on a phone</sub></td>
  </tr>
</table>

<sub>The book shown is "Snowballs, All in a Row", written and drawn by the app in December 2026: about a minute to make, 38 cents.</sub>

## Features

- **Characters you keep.** Describe one, or start from a photo or a kid's drawing. Each gets a profile, an avatar, and a role (hero or villain) per story.
- **19 art styles**, from watercolor and colored pencil to claymation, building blocks, 3D printed, origami and ukiyo-e.
- **A real book feel.** Books open off the shelf, pages turn under your finger, text sizes itself to the page, and night reading dims the book for a dark room.
- **Quizzes** at the end of every book: three comprehension questions and two to talk about.
- **Print and color.** Export a cut-and-staple mini-book or a storyboard as a PDF, built on the device. Turn any picture into a black and white coloring page.
- **Share a story** with a link that opens a read-only copy, no password needed.
- **A picture gallery** of every illustration, searchable by story, style and character.
- **Honest costs.** Every API call's real token usage is recorded, so Settings shows what each book actually cost. A 9 page book is about 55 cents.
- **Works offline** for books you have already read.

## How it is built

| Piece | What it does |
| --- | --- |
| **Vue 3, plain HTML/CSS/JS** | The whole app. No build step: what is in the repo is what is served. |
| **GitHub Pages** | Hosting. A push to `main` deploys the site. |
| **Cloudflare Worker** | A small proxy that holds the secret keys, checks the family password, signs image URLs and serves shared stories. |
| **OpenAI API** | GPT-6.2 Sol writes the stories, GPT Image 2.6 Flare draws them, GPT-6 Luna handles the small jobs. All model names live in one block at the top of [`js/api.js`](js/api.js). |
| **Supabase (Postgres)** | Stories, characters and the spend ledger. |
| **Cloudflare R2** | Every picture, with zero egress fees. |
| **Service worker + IndexedDB** | Installable, fast to load, and readable offline. |

```
index.html            the app shell and every screen
js/app.js             the Vue app: library, create flow, reader, settings
js/api.js             models, prompts, and every call to the Worker
js/pageCurl.js        the finger-following page turn
js/export.js          mini-book, storyboard and coloring page PDFs
js/sync.js            cloud sync for stories, characters and pictures
cloudflare-worker/    the Worker source
supabase/             database schema
CHANGELOG.txt         every release since v0.1, in plain language
```

## How releases ship

- **Site:** a push to `main` runs [`deploy-pages.yml`](.github/workflows/deploy-pages.yml). The same run also publishes the `next` branch at [`/next/`](https://brwilliams88.github.io/StoryTime/next/), a staging copy for testing a release before it goes live.
- **Releases:** [`release.yml`](.github/workflows/release.yml) reads the newest entry in the changelog and creates a tagged GitHub Release for it.
- **Worker:** [`deploy-worker.yml`](.github/workflows/deploy-worker.yml) deploys `cloudflare-worker/` with Wrangler when that folder changes, once the Cloudflare secrets are set. See [`cloudflare-worker/README.md`](cloudflare-worker/README.md).

## History

StoryTime started in May 2026 and was built with Claude Code. The [changelog](CHANGELOG.txt) is the full story: a text-only prototype in v0.3, saved characters in v0.5, cloud sync in v0.7, the bookshelf in v0.8, dozens of rounds on the page turn in v0.9, print exports in v1.2, the consistency engine in v1.3, and a new storyteller in v1.4.
