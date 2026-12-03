// =====================================================================
// api.js — Talking to OpenAI via the Cloudflare Worker proxy
// =====================================================================

const WORKER_URL = 'https://storytime-api.brwilliams88.workers.dev';

// Public base for share links (same Worker). Kept as its own accessor so that
// swapping in a custom domain later is a one-line change here.
function getWorkerUrl() { return WORKER_URL; }

// ----- Length presets -----
// More pages (not more words per page) to hit accurate reading times
// while keeping each page short enough to fit a phone screen.
const LENGTH_PRESETS = {
  short:   { total_pages: 4, words_per_page: 75, total_words: 300, minutes: 3 },
  regular: { total_pages: 6, words_per_page: 95, total_words: 570, minutes: 5 },
  long:    { total_pages: 9, words_per_page: 95, total_words: 855, minutes: 8 },
};

// =====================================================================
// MODELS (v1.4.0) — the ONE place model names live. When OpenAI retires a
// model, change it here (and its price in PRICING below); nothing else in
// the app names a model. The Worker passes model names straight through.
//   effort = reasoning effort for GPT-6 chat models ('none' | 'low' | ...).
// Chosen in the Dec 2026 lab (28 pictures + 12 stories, measured costs):
// Sol wrote clearly better stories; Flare drew in ~8s vs ~27s for Sunburst
// at the same price; low/medium/high were hard to tell apart at book size.
// =====================================================================
const MODELS = {
  story:      { id: 'gpt-6.2-sol', effort: 'low' },     // the storyteller
  helper:     { id: 'gpt-6-luna',  effort: 'none' },    // picture briefs, quizzes, summaries, genre fix
  builder:    { id: 'gpt-6-luna',  effort: 'none' },    // character profiles
  vision:     { id: 'gpt-6.2-sol', effort: 'low' },     // describes a character photo
  image:      { id: 'gpt-image-2.6-flare', quality: 'medium' },   // cover + pages
  imageSmall: { id: 'gpt-image-2.6-flare', quality: 'low' },      // thumbnails + coloring pages
};
// Friendly names for Settings › Account & Services
const MODEL_LABELS = {
  storyteller: 'GPT-6.2 Sol',
  pictures: 'GPT Image 2.6 Flare (medium) + cover anchor',
  helpers: 'GPT-6 Luna',
  small: 'GPT Image 2.6 Flare (low)',
};

const PRICING = {
  // $ per 1M tokens, chat models
  chat: {
    'gpt-6.2-sol':   { in: 2.00, out: 10.00 },
    'gpt-6.1-terra': { in: 1.00, out: 5.00 },
    'gpt-6-luna':    { in: 0.10, out: 0.50 },
  },
  // $ per 1M tokens for the Images API. Real costs are computed from the
  // usage block each call returns; reference/anchor images bill as imageIn.
  imageTokens: {
    'gpt-image-2.6-flare':    { textIn: 5.0, imageIn: 8.0, output: 30.0 },
    'gpt-image-2.6-sunburst': { textIn: 5.0, imageIn: 8.0, output: 30.0 },
  },
  // Fallback per-image table (1024x1024) — used ONLY if a response carries
  // no usage block. Output tokens measured in the lab: 824 / 1449 / 1756.
  image: {
    'gpt-image-2.6-flare':    { low: 0.025, medium: 0.044, high: 0.053 },
    'gpt-image-2.6-sunburst': { low: 0.025, medium: 0.044, high: 0.053 },
  },
};

// Cost of one chat call from its usage block (reasoning tokens bill as output
// and are already inside completion_tokens).
function chatCost(model, usage) {
  const r = PRICING.chat[model] || PRICING.chat[MODELS.story.id];
  const u = usage || {};
  return ((u.prompt_tokens || 0) * r.in + (u.completion_tokens || 0) * r.out) / 1e6;
}

// Build a chat request body for one of the MODELS roles.
// temperature is only sent when reasoning is off (reasoning models reject it).
function chatBody(role, messages, extra) {
  const m = MODELS[role];
  const body = { model: m.id, messages, reasoning_effort: m.effort };
  const x = Object.assign({}, extra || {});
  if (m.effort !== 'none') delete x.temperature;
  return Object.assign(body, x);
}

// Exact cost of one Images-API call, from the usage block it returned.
// Falls back to the price table if the response had no usage data.
function imageCostFromUsage(model, data, quality, size) {
  const u = data && data.usage;
  const rates = PRICING.imageTokens[model];
  if (u && rates && u.output_tokens != null) {
    const det = u.input_tokens_details || {};
    const imgIn = det.image_tokens || 0;
    const txtIn = det.text_tokens != null ? det.text_tokens : Math.max(0, (u.input_tokens || 0) - imgIn);
    return (txtIn * rates.textIn + imgIn * rates.imageIn + u.output_tokens * rates.output) / 1e6;
  }
  return costForImage(quality, size, model);
}

const GENRE_GUIDANCE = {
  'surprise-me':    'pick the genre that best fits the reader\'s other inputs',
  'adventure':      'an exciting journey with thrills and wonder',
  'fairy-tale':     'classic fairy-tale feel — magic, archetypes, satisfying resolution',
  'heartfelt':      'a warm, tender story about love and close relationships — the bond between the characters is the heart of it (a parent and child, two best friends, siblings, a grandparent, a beloved pet). Focus on caring for each other, small acts of kindness, feelings shared, and a gentle, moving, emotionally warm ending. Little or no villain — the warmth IS the story',
  'fantasy':        'a rich imaginative world with magical elements',
  'sci-fi':         'imaginative science-fiction — space, robots, gadgets, future worlds',
  'pirates':        'high seas adventure — ships, treasure, salty crews',
  'superhero':      'heroes with special abilities solving problems with bravery and heart',
  'mystery':        'a gentle puzzle to discover and solve',
  'spooky':         'playfully spooky — friendly ghosts, harmless surprises, no real fear',
  'animal-tales':   'animals are the main focus — their world, their feelings, their adventures',
  'dinosaurs':      'set in a world of dinosaurs — prehistoric jungles, roars, big footprints',
  'underwater':     'underwater adventure — deep sea, sea creatures, coral reefs, sunken treasures',
  'western':        'old west adventure — cowboys, frontier towns, dusty trails, horseback rides',
};

const INGREDIENT_GUIDANCE = {
  'funny':         'sprinkle in light humor and silly moments',
  'surprise':      'include a small unexpected twist that delights',
  'heartfelt':     'emotional warmth and meaningful connection — could be friendship, family love, romantic affection, parental love, or other meaningful bonds',
  'action-packed': 'keep momentum brisk with vivid scenes and motion',
  'bedtime':       'soft, calming, sleepy — pace slows toward the end like a lullaby. End with the characters falling asleep or in a peaceful resolution.',
  'puzzle':        'work in a clever puzzle or riddle that gets solved',
  'magical-object':'feature a magical object that matters to the plot',
  'battle':        'include a meaningful battle, duel, or competition. Intensity and weapon use should match the reader age (see age guidance).',
  'race':          'feature a race or time-pressured competition — could be cars, rockets, spaceships, animals, runners, or a desperate dash against a deadline',
  'save-the-day':  'one or more characters must save the day — protect their community, neighborhood, or world from danger, solve a major problem, or do something that helps many people',
};

// ----- Artwork style guidance -----
const ARTWORK_STYLE_GUIDANCE = {
  'surprise-me':    null,  // null = let the storyteller choose based on story context
  'watercolor':     'warm watercolor children\'s book illustration, soft painterly brushstrokes, gentle textures, hand-painted feel',
  'crayon':         'CHUNKY childlike crayon drawing, visible waxy strokes, paper texture peeking through, slightly imperfect coloring like a real kid drew it',
  'comic-book':     'classic American comic book illustration, bold black ink outlines, halftone dot shading, vibrant pop-art primary color palette, dynamic action poses',
  'anime':          'vibrant anime style with EXAGGERATED large expressive eyes, dynamic dramatic facial expressions, action-packed compositions, clean cel-shading',
  'pixel-art':      'Retro 16-bit video game aesthetic, distinctly PIXELATED rendering with VISIBLE BLOCKY PIXELS, limited classic console color palette. Background elements feel like vintage SNES/Genesis-era game environments — tiled grass, platforming sprites, classic game UI feel. Action poses, dynamic compositions, nostalgic gaming vibe',
  '3d-animation':   '3D Pixar-style CGI animation, expressive characters, soft volumetric lighting, glossy materials',
  'claymation':     'DEEPLY TEXTURED claymation stop-motion style, visible fingerprint marks and lumpy clay surfaces, slightly imperfect handmade modeling clay feel',
  'building-blocks':'scene built entirely from interlocking plastic toy bricks, blocky stud-topped pieces, primary colors, glossy plastic finish, toy-construction aesthetic',
  'stuffies':       'EVERY character rendered as a REAL, PHYSICAL stuffed animal / plush toy — photographic realism of the plush itself. Realistic soft fabric with visible fuzz, fluff, and fibers; yarn or felt details; stitched seams and visible thread stitching; button or glossy plastic safety eyes; slightly lumpy hand-sewn shape. Small authentic touches: a sewn-on fabric tag, a loose thread, or a tiny bit of stuffing peeking from a seam. NOT cartoon, NOT sketched, NOT flat illustration — they look like actual plush toys you could pick up. IMPORTANT: the SETTING and scenery follow the story (forest, ocean, space, castle, etc.) — do NOT default to a bedroom or toy shelf unless the story actually calls for it. Plush characters exist within the real story world',
  'paper-cutouts':  'Layered collage artwork made from CONSTRUCTION PAPER as if assembled by a child for an art project. Pieces are cut out with VISIBLY IMPERFECT scissor lines, some edges torn or ripped, occasional crinkled or slightly wrinkled paper. Pieces are stacked and overlapped, sometimes with visible glue spots. Backgrounds incorporate CARDBOARD with visible corrugated edges in places. Color palette is bright but limited like a kid\'s craft box. Recognizable characters and scenes, but with the charming imperfection of a kid\'s hands-on art project — enthusiastic and heartfelt rather than polished',
  'chalkboard':     'A SIMPLE, AMATEUR chalk drawing on a dark chalkboard — as if doodled by a child or an untrained hand, NOT by a professional artist. CRUDE and BASIC: wobbly uneven lines, rough simple shapes, stick-figure-level simplicity. STRICTLY LIMITED palette of just white chalk plus 2-3 other chalk colors. NO realistic shading, NO blending, NO gradients, NO fine detail — fills are flat, scratchy, and often left incomplete (just outlines, partially colored in). Lines are scratchy and broken with visible chalk dust and the occasional smudge or half-erased mark. The whole image should obviously read as basic chalkboard scribbles — flat, childlike, and unpolished. Avoid anything that looks skilled or detailed',
  // ----- New styles added v0.12.2 (each sampled before adding) -----
  '3d-printed':     'EVERY character AND the entire environment rendered as a real, physical FDM 3D-PRINTED diorama from a hobby-grade desktop printer. The horizontal FILAMENT PRINT LAYER LINES are DISTINCTLY, PROMINENTLY VISIBLE across every single surface — evenly spaced ridged striations that unmistakably read as stacked extruded-plastic print layers, a slightly coarser layer height like an affordable printer, following the contours of each form (curving around arms, faces, tree trunks, waves). Clear stair-stepping on sloped and curved surfaces, a faint vertical z-seam where each layer closes, occasional tiny support nubs — but still a clean, decent-quality print (not failed, melted or stringy). Matte PLA plastic with a slight satin sheen. MULTI-COLOR from different filament spools: each part is ONE FLAT, SOLID, UNIFORM filament color (red jacket, tan skin, green dragon, brown log, green trees, blue water) with clean color changes at part boundaries — the color IS the plastic, never painted gradients or soft shading. CRITICAL: a COMPLETE printed SCENE, not an isolated figurine — the WHOLE story setting is 3D-printed too: printed trees, grass, ground, rocks, water and waves, buildings, background objects, and a printed backdrop/sky. Setting follows the story. Do NOT place the models on a blank white or empty studio background — FILL the frame with the printed diorama world. Soft natural lighting. NOT smooth CGI, NOT clay, NOT ceramic — the stacked printed FILAMENT layer texture must be obvious on every surface',
  'photorealistic': 'PHOTOREALISTIC cinematic illustration, rendered like a high-end film still or professional photograph. Physically accurate natural lighting, soft global illumination, realistic materials and micro-textures (skin, fur, fabric, wood, water), shallow depth of field with gentle bokeh, subtle atmospheric haze, and rich believable color grading with true-to-life detail. Warm, wondrous and inviting rather than gritty — the magic comes from lifelike beauty. NOT cartoon, NOT painterly — convincingly real',
  'stained-glass':  'STAINED-GLASS window artwork: every shape formed from panels of luminous colored glass separated by bold black LEAD CAME outlines (thick dark contour lines around every element). Jewel-tone palette — ruby, sapphire, emerald, amber, amethyst — with visible glass texture, subtle streaks and small bubbles in each pane, and a radiant BACKLIT glow as if bright sunlight streams through the window. Simplified elegant shapes, a decorative geometric border framing the scene. Reverent, glowing, cathedral-storybook beauty',
  'colored-pencil': 'Hand-drawn COLORED PENCIL illustration on lightly textured paper. Soft, warm, layered pencil strokes with visible directional hatching and the gentle tooth of the paper showing through. Buildable translucent color, softly blended but never photographic, with lightly sketchy contour lines and delicate shading. Cozy, tactile, hand-made children\'s-book warmth — like a beautifully finished drawing from a premium pencil set. Rich but soft colors, no harsh outlines, no flat digital fills',
  'oil-painting':   'Classic OIL PAINTING illustration in the tradition of golden-age storybook art. Rich, buttery, visible BRUSHSTROKES and palette-knife texture, luminous glazed layers, deep painterly color and dramatic chiaroscuro lighting. Impasto highlights catch the light while soft edges melt into shadow. Warm, timeless, museum-quality fairy-tale atmosphere with a textured canvas feel — NOT smooth, NOT digital',
  'ukiyo-e':        'Traditional Japanese UKIYO-E woodblock print. Flat areas of muted natural color, bold confident black outlines, and the characteristic hand-printed look — subtle wood-grain texture, gentle ink gradations (bokashi), and visible paper fiber. Stylized rolling waves, drifting clouds, and delicate linework in the manner of Hokusai and Hiroshige. Elegant asymmetric composition, decorative patterns on clothing, and a soft washi-paper background. Serene, refined, and distinctly Edo-period',
  'origami':        'The entire scene — foreground AND background — built from folded ORIGAMI paper as one complete papercraft diorama. Every character and object is a crisp paper sculpture with sharp geometric creases, visible fold lines and flat angular facets, made of textured origami paper with a subtle grain. Clean solid colors, layered folded forms casting soft realistic shadows. CRITICAL: the setting itself must also be made of folded/layered paper — a paper sky, paper ground, paper trees, hills, buildings, clouds, waves, etc. filling the whole frame. NEVER a plain solid-white or empty background: the subject must sit inside a full origami world, edge to edge. Precise, elegant and handcrafted, photographed under gentle light. NOT drawn or painted — actual folded paper',
  'candy-world':    'CANDY is the MEDIUM the entire picture is physically made from — EVERY character and EVERY object is sculpted and built out of real candy and confectionery, like an elaborate gingerbread-house display. The characters themselves are literally made of sweets: gingerbread-cookie bodies with piped royal-icing details, translucent chewy GUMMY-BEAR bodies, molded milk-chocolate limbs, candy-cane arms, marshmallow tummies, gumdrop buttons and noses, licorice-lace whiskers, round candy or chocolate-drop eyes, sprinkles and edible-glitter freckles. Objects are candy too — a basket woven from pretzel sticks and licorice, a boat carved from a chocolate bar, trees of lollipops and spun cotton candy, ground of crushed-cookie soil. Glossy, sugary, slightly sticky surfaces with visible sugar crystals, sheen, and drips of frosting; bright saturated candy colors. Rendered like a real, mouth-watering confectionery sculpture with realistic candy textures — joyful and delicious. NOT normal characters standing in a candy-themed setting: the characters and everything else literally ARE candy',
};


// =====================================================================
// STORY PROMPT BUILDER
// =====================================================================
function buildStoryPrompt(formData, selectedCharacters, recentTitles) {
  const lengthInfo = LENGTH_PRESETS[formData.length] || LENGTH_PRESETS.regular;
  const genreLabel = (formData.genre || 'surprise-me').replace('-', ' ');
  const genreNote = GENRE_GUIDANCE[formData.genre] || GENRE_GUIDANCE['surprise-me'];
  const ingredientNotes = (formData.ingredients || []).map(i => INGREDIENT_GUIDANCE[i]).filter(Boolean);
  const isBedtime = (formData.ingredients || []).includes('bedtime');
  const hasStoryDetails = formData.storyDetails && formData.storyDetails.trim();

  // Age-scaled intensity + violence guidance
  const ageRange = formData.ageRange || '6-7';
  const [ageMin, ageMax] = ageRange.split('-').map(n => parseInt(n, 10));
  const midAge = Math.round((ageMin + ageMax) / 2);
  let intensityNote;
  let vocabNote;
  if (ageMax <= 3) {
    intensityNote = `For young readers (ages ${ageRange}), keep stakes gentle. Conflict is symbolic — chases, gentle disagreements, helping each other. NO weapons or fighting violence. Resolution quick and reassuring.`;
    vocabNote = `VOCABULARY: Use simple, familiar everyday words a toddler hears in daily life. Short, clear sentences. Playful and repeated words are great. Avoid abstract, literary, or rare words entirely.`;
  } else if (ageMax <= 5) {
    intensityNote = `For young readers (ages ${ageRange}), keep stakes gentle. Conflict is symbolic — chases, gentle disagreements, helping each other. NO weapons or fighting violence. Resolution quick and reassuring.`;
    vocabNote = `VOCABULARY: Use clear, simple words and short sentences. You may introduce an occasional fun new word ONLY if its meaning is obvious from the surrounding sentence. Avoid advanced or literary vocabulary.`;
  } else if (ageMax <= 7) {
    intensityNote = `For these readers (ages ${ageRange}), stakes can feel real. Mild action is welcome: swords, magic spells, chases, captures, escapes. NO real violence or graphic detail. Battles end with resolution, not harm. Some character growth.`;
    vocabNote = `VOCABULARY: Use common, grade-appropriate words for a 6-7 year old. A few slightly richer words are fine if the sentence makes their meaning clear. Avoid advanced or literary words.`;
  } else {
    intensityNote = `For these older readers (ages ${ageRange}), don't water down challenges. Real action allowed: weapons, tactical battles, genuine peril, even mild violence is appropriate (a hero dodges a strike, lands a clean hit, etc). NO gore, NO graphic harm to good characters. Make stakes feel earned. Avoid soft endings unless the genre calls for it.`;
    vocabNote = `VOCABULARY: Keep words accessible for ages 8-10 and natural to read aloud. You may use varied, descriptive language, but AVOID advanced/literary words that would send a child to a dictionary — e.g. NOT "macabre", "embodiment", "malice", "bellowed", "perseverance". Prefer plain synonyms ("spooky", "spirit", "meanness", "shouted", "keep trying").`;
  }

  const lines = [];

  lines.push(
    `You are a master children's storyteller AND art director. Tell a great story AND describe vivid illustrations.`,
    ``
  );

  lines.push(
    `STORY CRAFT REQUIREMENTS:`,
    `- Tell ONE cohesive story with a clear arc: setup, rising action, a moment of change or discovery, and a resolved conclusion.`,
    `- Characters introduced on page 1 stay consistent throughout — same names, personalities, voices. Do NOT introduce new important characters in the final page.`,
    `- Use varied sentence rhythm and beautiful read-aloud language.`,
    `- LAYOUT: write each page as 1 to 4 short paragraphs, separated by a blank line. When a new person speaks, start a new paragraph. Paragraph breaks take up room on the page, so stay inside the word cap.`,
    `- ${intensityNote}`,
    `- ${vocabNote}`,
  );

  if (isBedtime) {
    lines.push(`- BEDTIME story: pace slows toward the end like a lullaby; finish with peace and stillness.`);
  } else {
    lines.push(`- Ending should be SATISFYING and RESOLVED, not necessarily calm. Match the energy of the genre.`);
  }

  if (ingredientNotes.length > 0) lines.push(`- Story ingredients to weave in: ${ingredientNotes.join('; ')}.`);
  if (formData.theme && formData.theme.trim()) {
    lines.push(`- Gently weave in this theme: ${formData.theme.trim()}. Do not be preachy or didactic.`);
  }

  lines.push(``);

  lines.push(
    `PAGE STRUCTURE:`,
    `- The book has exactly ${lengthInfo.total_pages} pages.`,
    `- Each page's text MUST be at most ${Math.round(lengthInfo.words_per_page * 1.1)} words (target: ~${lengthInfo.words_per_page}). HARD CONSTRAINT — pages MUST fit on a phone screen without scrolling. Brevity is better than overrun. NEVER exceed the cap.`,
    ``
  );

  // Style anchor — either user-selected or AI-chosen
  const styleAnchorOverride = ARTWORK_STYLE_GUIDANCE[formData.artStyle];

  lines.push(
    `ILLUSTRATION REQUIREMENTS:`,
    `- Each page gets its OWN unique illustration.`,
  );

  if (styleAnchorOverride) {
    lines.push(`- Use this EXACT illustration style for "style_anchor": "${styleAnchorOverride}". Do not deviate or rephrase — output it verbatim.`);
  } else {
    lines.push(`- Choose ONE consistent illustration style for the whole story that fits the genre and mood (e.g. "warm watercolor", "pixel art", "soft pastel cartoon"). Output as "style_anchor".`);
    lines.push(`- ALSO output "chosen_art_style": the single closest match from this exact list for the style you chose — one of: watercolor, crayon, comic-book, anime, pixel-art, 3d-animation, claymation, building-blocks, stuffies, paper-cutouts, chalkboard, 3d-printed, photorealistic, stained-glass, colored-pencil, oil-painting, ukiyo-e, origami, candy-world. Choose a COLORFUL style — never a plain black-and-white or monochrome pencil look. Output the value verbatim (e.g. "watercolor").`);
  }

  if ((formData.genre || 'surprise-me') === 'surprise-me') {
    lines.push(`- ALSO output "chosen_genre": the single closest match from this exact list for the genre you actually wrote — one of: adventure, fairy-tale, heartfelt, fantasy, sci-fi, pirates, superhero, mystery, spooky, animal-tales, dinosaurs, underwater, western. Output the value verbatim (e.g. "pirates").`);
  }

  lines.push(
    `- Plus a separate "cover_image_prompt" for the book cover — describe the SCENE only. Do NOT mention "book cover" or include the story title in the image_prompt. The title is shown separately above the image.`,
    `- The cover must be EMBLEMATIC of the whole story — prefer a moment from the MIDDLE or CLIMAX, or a symbolic wide shot of the story's world, never the opening scene. It must NOT depict the same moment, action, or setting as page 1's image_prompt: the reader sees the cover and then opens to page 1, and those two pictures should feel clearly different (different place or different moment in the journey, different framing).`,
    `- Each image_prompt MUST include a specific ACTION VERB — show what characters are DOING, not just standing. Specify the moment.`,
    `- Vary CAMERA ANGLE / COMPOSITION across the story: close-ups, wide shots, over-the-shoulder, top-down, etc. Don't repeat the same framing.`,
    `- Use exact character names as provided.`,
    `- VARIETY in who appears: not every image needs all characters. Some scenes show one character. Some show several. Some show only scenery or an important object (when that's the visual heart of the page). Match what the page text is really about.`,
    `- Images should depict EXACTLY what the page text describes — no inventing scenes not in the text.`,
    `- The app will enrich your image prompts further before sending to the image model — your job is to nail the SCENE accurately.`,
    `- Each page also carries a "continuity" line: the VISUAL state that carries into that scene — the outfit each character currently wears (note any change), objects they have acquired and still carry, and the location + time of day. Keep it to ONE short sentence; it keeps the illustrations consistent as the story develops.`,
    `- OUTFITS: the named characters wear the signature outfit from their Visual description on every page. Only change an outfit when the story itself changes it (pyjamas at bedtime, a costume, a swimsuit), and then say so in "continuity". Never invent a different everyday outfit.`,
    `- SUPPORTING CAST: if you invent side characters who appear on MORE THAN ONE page (the dads, a shopkeeper, a dragon), list each once in "cast" with a short fixed label and a one-sentence look (age, build, hair, clothing colours). Use that exact label for them in every image_prompt. One-off background people do not go in "cast".`,
    ``
  );

  if (selectedCharacters && selectedCharacters.length > 0) {
    lines.push(`CHARACTERS IN THIS STORY:`);
    lines.push(`Use these EXACT names. Do not modify, prefix, or combine them.`);
    selectedCharacters.forEach(c => {
      const rolePart = c.role && c.role !== 'none' ? ` (Role: ${c.role === 'good-guy' ? 'Good Guy / hero' : 'Bad Guy / villain'})` : '';
      lines.push(`- ${c.name}${rolePart}`);
      lines.push(`  Visual: ${c.visual_description}`);
      if (c.user_description && c.user_description.trim()) {
        lines.push(`  Notes: ${c.user_description.trim()}`);
      }
    });
    lines.push(``);
  }

  if (hasStoryDetails) {
    lines.push(
      `STORY DETAILS (HIGHEST PRIORITY — reader's specific direct requests):`,
      formData.storyDetails.trim(),
      ``,
      `If these conflict with other parameters, prioritize the story details.`,
      ``
    );
  }

  lines.push(`OTHER PARAMETERS:`);
  lines.push(`- Target reader age range: ${ageRange} years old (write for the middle of this range, ~age ${midAge}).`);
  lines.push(`- Total length: ~${lengthInfo.total_words} words, ~${lengthInfo.minutes} min read aloud`);
  lines.push(`- Genre: ${genreLabel} — ${genreNote}`);

  if (!selectedCharacters || selectedCharacters.length === 0) {
    lines.push(`- Main characters: invent original, memorable characters specifically suited to the genre and age. Give them names and personality.`);
  }

  lines.push(``);

  lines.push(
    `OUTPUT FORMAT:`,
    `Return ONLY valid JSON. No markdown, no commentary.`,
    `Exact structure:`,
    `{`,
    `  "title": "a short, DISTINCTIVE, story-specific title — see TITLE RULES",`,
    `  "summary": "a brief 2-sentence back-cover blurb (~30-45 words), inviting, names the main character(s), no spoilers. VARY the opening — do NOT start with 'Join'; use a different style each time (a question, a vivid setting, a character moment, or the stakes)",`,
    `  "style_anchor": "the consistent illustration style for this entire story (a descriptive phrase)",`,
    `  "chosen_art_style": "(only if you chose the style yourself) the closest match from the provided list, verbatim",`,
    `  "chosen_genre": "(only if the genre was left to you) the closest match from the provided genre list, verbatim",`,
    `  "cast": [ { "name": "the baker", "look": "one sentence: age, build, hair, clothing colours" } ],`,
    `  "cover_image_prompt": "vivid scene for the cover — describe characters and setting only, no mention of 'book cover' or text",`,
    `  "pages": [`,
    `    { "page_number": 1, "text": "...", "image_prompt": "scene description with action verb and composition", "continuity": "one short sentence: current outfits, objects carried, location + time of day" },`,
    `    { "page_number": 2, "text": "...", "image_prompt": "...", "continuity": "..." }`,
    `  ]`,
    `}`,
    `Output the keys in exactly this order. "cast" is an empty array when there are no recurring side characters.`,
    ``,
    `TITLE RULES:`,
    `- The title must be DISTINCTIVE and specific to THIS story: draw it from the story's most memorable object, moment, place or twist (a story about trading a dollar up to a house wants a title like "Seven Swaps to a House", not "Kai's Trading Adventure").`,
    `- Genre words (Adventure, Quest, Mystery...) are allowed only when they genuinely earn their place — never as a default. Avoid formulaic patterns like "<Name>'s <Adjective> <Genre-word>".`,
    `- Vary title STRUCTURE from book to book: sometimes an object ("The Golden Lantern"), a place, a question, a number, a phrase from the story.`
  );

  if (recentTitles && recentTitles.length) {
    lines.push(
      ``,
      `RECENT TITLES in this reader's library — make the new title feel clearly different from ALL of these (different words, different structure):`,
      ...recentTitles.slice(0, 10).map(t => `- ${t}`)
    );
  }

  return lines.join('\n');
}


// =====================================================================
// GENERATE STORY
// =====================================================================
// The story streams (v1.4.0). onPartial(partialStory) fires as the reply
// arrives, each time with every field / page that is COMPLETE so far, so
// the app can start drawing the cover while the pages are still being
// written. Works through an older Worker too: that one buffers the whole
// reply, so the partials simply all arrive at the end (no speed-up, no harm).
async function generateStory(formData, selectedCharacters, password, recentTitles, onPartial) {
  const prompt = buildStoryPrompt(formData, selectedCharacters, recentTitles);
  const requestBody = chatBody('story', [{ role: 'user', content: prompt }], {
    response_format: { type: 'json_object' },
    stream: true,
    stream_options: { include_usage: true },
  });

  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    let emitted = false;
    try {
      return await streamOpenAIChatJson(requestBody, password, prompt, (p) => { emitted = true; if (onPartial) onPartial(p); });
    } catch (err) {
      lastError = err;
      // Only a failure BEFORE anything streamed is safe to retry silently —
      // after that, pictures may already be drawing from the first attempt.
      if (emitted || err.isAuth || attempt === 1) break;
      await new Promise(r => setTimeout(r, 1200));
    }
  }
  throw lastError;
}

// Largest valid prefix of a still-streaming JSON object. Cuts only where a
// top-level field, or an element of a top-level array (a page), has fully
// arrived — so every page in the result is complete, never half-written.
function parsePartialJson(text) {
  const stack = [];
  let inStr = false, esc = false, cut = -1, closers = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{' || ch === '[') { stack.push(ch); continue; }
    if (ch === '}' || ch === ']') {
      stack.pop();
      if (stack.length === 1) { cut = i + 1; closers = '}'; }
      else if (stack.length === 2 && stack[1] === '[') { cut = i + 1; closers = ']}'; }
      else if (stack.length === 0) { cut = i + 1; closers = ''; }
      continue;
    }
    if (ch === ',' && stack.length === 1) { cut = i; closers = '}'; }
  }
  if (cut < 0) return null;
  try { return JSON.parse(text.slice(0, cut) + closers); } catch (e) { return null; }
}

async function streamOpenAIChatJson(requestBody, password, promptForReturn, onPartial) {
  const response = await fetch(`${WORKER_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-App-Password': password },
    body: JSON.stringify(requestBody),
  });
  if (response.status === 401) { const e = new Error('Wrong password. Open Settings to reset.'); e.isAuth = true; throw e; }
  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`API call failed (HTTP ${response.status}): ${errText}`);
  }

  let content = '', usage = null, raw = '', lastLen = 0;
  const feedLine = (line) => {
    if (!line.startsWith('data:')) return;
    const d = line.slice(5).trim();
    if (!d || d === '[DONE]') return;
    let j; try { j = JSON.parse(d); } catch (e) { return; }
    if (j.error) throw new Error((j.error && j.error.message) || 'The story stream reported an error.');
    if (j.usage) usage = j.usage;
    const delta = j.choices && j.choices[0] && j.choices[0].delta;
    if (delta && typeof delta.content === 'string') content += delta.content;
  };
  const emit = () => {
    if (!onPartial || content.length === lastLen) return;
    lastLen = content.length;
    const partial = parsePartialJson(content);
    if (partial) onPartial(partial);
  };

  if (response.body && response.body.getReader) {
    const reader = response.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = dec.decode(value, { stream: true });
      raw += chunk; buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) feedLine(line.trim());
      emit();
    }
    if (buf.trim()) feedLine(buf.trim());
  } else {
    raw = await response.text();
    raw.split('\n').forEach(l => feedLine(l.trim()));
  }

  // Not a stream after all (a plain JSON completion)? Read it the old way.
  if (!content) {
    try {
      const whole = JSON.parse(raw);
      if (whole.error) throw new Error(whole.error.message || 'The storyteller returned an error.');
      content = whole.choices[0].message.content || '';
      usage = whole.usage || usage;
    } catch (e) { if (!(e instanceof SyntaxError)) throw e; }
  }
  emit();

  let parsed;
  try {
    parsed = JSON.parse(content.replace(/^\s*```(?:json)?/, '').replace(/```\s*$/, ''));
  } catch (e) {
    const err = new Error('The story did not arrive in one piece. Please try again.');
    err.isJsonParseError = true;
    throw err;
  }

  const u = usage || { prompt_tokens: 0, completion_tokens: 0 };
  return {
    story: parsed,
    prompt: promptForReturn,
    rawResponse: { model: requestBody.model, usage: u, content },
    tokens: u,
    cost: chatCost(requestBody.model, u),
    parsed,
  };
}

async function callOpenAIChat(requestBody, password, promptForReturn) {
  const response = await fetch(`${WORKER_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-App-Password': password },
    body: JSON.stringify(requestBody),
  });

  if (response.status === 401) throw new Error('Wrong password. Open Settings to reset.');
  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`API call failed (HTTP ${response.status}): ${errText}`);
  }

  const data = await response.json();
  let parsed;
  try {
    parsed = JSON.parse(data.choices[0].message.content);
  } catch (e) {
    const err = new Error('The AI returned content I could not parse as JSON.');
    err.isJsonParseError = true;
    throw err;
  }

  const usage = data.usage || { prompt_tokens: 0, completion_tokens: 0 };
  return {
    story: parsed,
    prompt: promptForReturn,
    rawResponse: data,
    tokens: usage,
    cost: chatCost(requestBody.model, usage),
    parsed,
  };
}


// =====================================================================
// CHARACTER: Enhance — now returns tagline + visual_description + safe_fallback
// =====================================================================
async function enhanceCharacterDescription(name, userDescription, password) {
  const prompt = `You are helping create a stable character profile for use across multiple children's book stories and illustrations.

Given the rough input below, return JSON with FOUR things:

1. "tagline" — 3 to 6 words that identify this character at a glance (e.g. "8-year-old curious boy", "magical purple unicorn", "yellow electric mouse-creature", "grumpy mountain dwarf").

2. "visual_description" — a richly detailed ~100–150 word visual + personality description. Include: hair, eyes, skin, build, distinctive features, signature outfit or look, posture, energy, personality, voice/mannerisms. Preserve all user inputs faithfully. CRITICAL: if the input describes someone's appearance (especially from a photo), keep their visual details EXACTLY — skin tone, hair color and texture, eye color, glasses, and facial hair. Never lighten skin, change hair or eye color, or remove glasses or facial hair. These details are what make the character resemble the real person.

3. "safe_fallback_name" — a generic alternate name for image generation if the original name is copyright-blocked. For copyrighted characters this MUST be clearly different (e.g. "Darth Vader" → "Lord Vorath", "Pikachu" → "Sparkpaw", "Elsa" → "Frosthild"). For original characters, this can be the same as the original name.

4. "safe_fallback_visual_description" — the SAME character, visually recognizable (preserve hair color, signature outfit colors, powers, archetype), but rephrased to avoid triggering image-AI copyright filters. KEY TECHNIQUES:
   - Replace franchise-specific phrases with descriptive equivalents:
     "ice powers" → "frost magic that crystallizes the air"
     "her tiara from coronation" → "a delicate silver crown"
     "iconic angular helmet" → "a sleek angular black helmet"
     "lightsaber" → "a glowing energy sword"
   - Avoid named items from the source franchise.
   - Avoid the franchise name (don't say "her Frozen-style dress" — say "a flowing pale blue gown with crystalline details").
   - Use natural, descriptive English instead of franchise terminology.
   - PRESERVE: hair color, outfit colors, build, signature powers, archetype, accessories. Don't change the character into someone different.

Character name: ${name}
User-provided description: ${userDescription || '(none — invent a delightful original from the name)'}

Return ONLY valid JSON (no other text):
{
  "tagline": "...",
  "visual_description": "...",
  "safe_fallback_name": "...",
  "safe_fallback_visual_description": "..."
}`;

  const requestBody = chatBody('builder', [{ role: 'user', content: prompt }], {
    response_format: { type: 'json_object' },
    temperature: 0.8,
  });

  const result = await callOpenAIChat(requestBody, password, prompt);
  return {
    tagline: result.parsed.tagline,
    visual_description: result.parsed.visual_description,
    safe_fallback_name: result.parsed.safe_fallback_name,
    safe_fallback_visual_description: result.parsed.safe_fallback_visual_description,
    cost: result.cost,
    tokens: result.tokens,
  };
}


// =====================================================================
// CHARACTER: Generate Random
// =====================================================================
async function generateRandomCharacter(password) {
  const prompt = `Invent a delightful, original character for a children's bedtime story.

Return ONLY valid JSON:
{
  "name": "the character's name",
  "tagline": "3-6 word identifier",
  "user_description": "1–2 sentences a parent might write",
  "visual_description": "100–150 word richly detailed visual + personality description",
  "safe_fallback_name": "alternate name for fallback (for original characters, can be the same or similar)",
  "safe_fallback_visual_description": "same character described generically (no copyrighted terms)"
}

Make the character memorable, specific, charming. Avoid generic archetypes.`;

  const requestBody = chatBody('builder', [{ role: 'user', content: prompt }], {
    response_format: { type: 'json_object' },
    temperature: 1.0,
  });

  const result = await callOpenAIChat(requestBody, password, prompt);
  return { character: result.parsed, cost: result.cost, tokens: result.tokens };
}


// =====================================================================
// IMAGE PROMPT ENRICHMENT (two-stage)
// Cheap, fast helper-model call that turns a basic scene prompt into a
// detail-rich one matching ChatGPT-style background expansion.
// =====================================================================
async function enrichImagePrompt(styleAnchor, basicPrompt, pageText, characters, password, storySoFar, prevEnriched, cast) {
  let charBlock = (characters && characters.length > 0)
    ? characters.map(c => `- ${c.name}: ${c.visual_description}`).join('\n')
    : '(none — generic scene)';
  if (cast && cast.length) {
    charBlock += '\nRecurring side characters (refer to each by this exact label, keep this look):\n'
      + cast.map(c => `- ${c.name}: ${c.look}`).join('\n');
  }

  const continuityBlock = `
CONTINUITY — keep the pictures consistent across the book (use the story so far below):
- If the story established that a character gained, was given, or is wearing/holding a specific item (a hat, a flower in her hair, a gift, a sword, a balloon, etc.), keep that SAME item — same look and colour — on/with that character here too, WHENEVER that character appears — unless the story says it was removed, lost, given away, used up, or left behind. Match how the item was described earlier.
- Do NOT invent items the story hasn't established, and do NOT force an item into a scene where it wouldn't naturally still be. Use judgment — carry things over only when it makes sense.
- If a character has left, said goodbye, gone to sleep, been defeated, or is otherwise no longer present according to the story so far, do NOT show them in this image — UNLESS this page's text brings them back.
- Only depict the characters and objects that this page's text and the story so far actually support.

Story so far (earlier pages — for continuity ONLY; illustrate THIS page's text):
${storySoFar && storySoFar.trim() ? storySoFar : '(this is the first page)'}
`;

  const prompt = `Take this basic illustration brief and turn it into a vivid, detail-rich prompt for an AI image model.

ADD these enrichments:
- Specific composition / camera angle (close-up, wide shot, over-the-shoulder, top-down, low angle, etc). VARY it: pick a framing clearly DIFFERENT from the previous page's, so the book doesn't repeat the same staging page after page.${prevEnriched ? `
  The previous page's illustration prompt began: "${String(prevEnriched).slice(0, 160)}..." — choose a DIFFERENT camera angle and staging than that.` : ''}
- Lighting and mood (warm afternoon sun, dim candlelight, moonlight, etc)
- Active verbs — show what's happening, not static description
- Sensory details (textures, colors, atmosphere)
- Keep the SAME scene, characters, and key visual elements — don't change the content
- Stay in the specified illustration style
${continuityBlock}
OUTPUT: a single paragraph prompt for the image model. No JSON, no commentary, just the prompt.

Illustration style: ${styleAnchor}

Basic prompt: ${basicPrompt}

Page text being illustrated (image should match this exactly):
"${pageText}"

Characters that may appear:
${charBlock}

Output the enriched image prompt now:`;

  const requestBody = chatBody('helper', [{ role: 'user', content: prompt }], { temperature: 0.7 });

  const result = await callOpenAIChatRaw(requestBody, password);
  return { enriched: result.text.trim(), cost: result.cost, tokens: result.tokens };
}

// Variant that returns raw text (not JSON-parsed)
async function callOpenAIChatRaw(requestBody, password) {
  const response = await fetch(`${WORKER_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-App-Password': password },
    body: JSON.stringify(requestBody),
  });
  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`API call failed (HTTP ${response.status}): ${errText}`);
  }
  const data = await response.json();
  const text = data.choices[0].message.content;
  const usage = data.usage || { prompt_tokens: 0, completion_tokens: 0 };
  return { text, cost: chatCost(requestBody.model, usage), tokens: usage };
}


// =====================================================================
// IMAGE GENERATION (model: MODELS.image)
// =====================================================================
// v1.3.1 "anchor discipline" (each rule verified in the offline lab):
//  - SCENE-SCOPED CAST: only characters actually present in this page's
//    scene/text get a visual description. Before this, every page carried
//    every character's description, so the model cast absent characters as
//    the story's strangers ("a girl" was drawn as Akhil).
//  - REFERENCE CONTRACT + ANTI-BLEED (only when an anchor image rides
//    along): the anchor governs style + named characters ONLY — never
//    composition, and never lends its faces/outfits to strangers. Both
//    halves are required: scene-scoping alone still left an Akhil
//    look-alike, because the model could see him in the anchor picture.
// opts: { pageText, anchored, isCover, cast }
//   cast (v1.4.0) — side characters the storyteller invented who recur
//   across pages; described only on the pages they appear in.
function buildImagePrompt(styleAnchor, scenePrompt, characters, useFallback, continuity, opts) {
  const o = opts || {};
  const parts = [];
  if (styleAnchor) {
    parts.push(`Illustration style: ${styleAnchor}. Maintain this exact style consistently across all images in this story.`);
    // The GPT Image 2.x models render literally and richly — without this
    // they drift softer styles (colored pencil, crayon, watercolor) toward
    // detailed realism. Deliberately style-neutral wording so photoreal /
    // 3D styles are not harmed either.
    parts.push(`STYLE FIDELITY: stay strictly faithful to the illustration style described above — match its texture, linework, color handling, and level of stylization exactly. Do not render more photorealistically or in finer detail than the style itself calls for; the style defines the ceiling.`);
  }
  if (o.anchored) {
    parts.push(`REFERENCE IMAGE: an image from this same storybook is attached. Use it ONLY to match (a) the illustration style, rendering technique and colour palette, and (b) the exact appearance of the named characters listed below who also appear in it. Do NOT copy its composition, camera angle, character poses, staging, background or layout — this is a DIFFERENT moment in the story and must be framed exactly as the Scene describes. NEVER reuse the reference's faces, hairstyles or clothing for anyone who is not named below.`);
  }
  parts.push(`Scene: ${scenePrompt}`);
  parts.push(`COMPOSITION: follow the camera angle, framing and staging described in the Scene exactly — it is deliberately different from the other pages of this book.`);
  if (continuity && String(continuity).trim()) {
    parts.push(`Continuity (visual facts carried from earlier pages — keep these exactly): ${String(continuity).trim()}`);
  }

  // ---- scene-scoped cast ----
  const all = characters || [];
  const haystack = ((scenePrompt || '') + ' ' + (o.pageText || '') + ' ' + (continuity || '')).toLowerCase();
  const inScene = (c) => {
    if (o.isCover) return true;                      // the cover is the group shot
    if (c.use_fallback) return true;                 // fallback aliases may not literal-match — keep, to be safe
    const esc = String(c.name || '').toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return esc && new RegExp('\\b' + esc + '\\b').test(haystack);
  };
  const present = all.filter(inScene);
  const absent = all.filter(c => !present.includes(c)).map(c => c.name).filter(Boolean);

  if (present.length > 0) {
    parts.push(`Character references — these are the ONLY named characters in this image (match their appearance exactly):`);
    present.forEach(c => {
      parts.push(`- ${c.name}: ${c.visual_description}`);
    });
  }
  // Recurring side characters (the dads, the shopkeeper): described the same
  // way on every page they appear in, so they stop changing between pages.
  const sideHere = (o.cast || []).filter(c => c && c.name && c.look &&
    (o.isCover ? (scenePrompt || '').toLowerCase().includes(String(c.name).toLowerCase())
               : haystack.includes(String(c.name).toLowerCase())));
  if (sideHere.length > 0) {
    parts.push(`Recurring side characters in this story — draw each one EXACTLY like this every time they appear:`);
    sideHere.forEach(c => { parts.push(`- ${c.name}: ${c.look}`); });
  }
  if (!o.isCover && all.length > 0) {
    const cast = present.map(c => c.name).join(', ') || 'none';
    if (o.anchored && absent.length > 0) {
      parts.push(`ANTI-BLEED: the attached reference image may also show ${absent.join(', ')}, who ${absent.length === 1 ? 'is' : 'are'} NOT in this scene. Do not include ${absent.join(', ')} anywhere in this image. Any other person here is a DIFFERENT person and must be visibly distinct from ${absent.join(', ')} — different face shape, different hairstyle, different skin tone, different eyewear, and completely different clothing colours and patterns.`);
    }
    parts.push(`CAST OF THIS PAGE: the only named characters here are: ${cast}. Do NOT add any other named character from this story to this page${absent.length ? ' — in particular do NOT include ' + absent.join(', ') : ''}. Every other person the Scene calls for (a girl, a boy, a shopkeeper, passers-by)${sideHere.length ? ', apart from the recurring side characters listed above,' : ''} is a STRANGER who has never appeared before — invent them fresh with clearly DIFFERENT face, hair, skin tone, build and clothing from the named characters. It is completely fine for a page to show only one named character, or none.`);
  }
  if (useFallback) {
    parts.push(`The characters in this image are ORIGINAL CREATIONS for this story. Do not interpret them as references to any existing copyrighted or trademarked characters from films, games, or shows. Render them based solely on the descriptions provided.`);
  }
  parts.push(`BACKGROUND: always depict the story's actual setting filling the whole frame. NEVER a plain solid-white, blank, or empty background — render the environment (sky, ground, room, landscape, etc.) in the chosen art style, unless the scene text explicitly calls for an empty void.`);
  parts.push(`TEXT RULES: Do NOT add ANY text overlays, captions, narration, titles, or speech/thought bubbles. No words floating on the image, no "The End", no dialogue or caption bubbles of any kind. The ONLY text allowed is incidental text that naturally belongs to an object in the scene itself — e.g. on a sign, a book cover, a label, or clothing. Never add text that describes, narrates, or quotes the scene.`);
  if (styleAnchor) {
    parts.push(`Reminder: render in this exact style: ${styleAnchor}.`);
  }
  return parts.join('\n\n');
}

// options: { quality, size, model, anchorBlob }
//   model      — defaults to MODELS.image
//   anchorBlob — optional small reference image (the 256px cover anchor):
//                when present the call goes through /v1/images/edits so the
//                model keeps characters/palette consistent with the anchor.
//                Anchor input bills by measured image tokens (256px ≈ $0.002).
async function generateImage(fullPrompt, password, options = {}) {
  const quality = options.quality || MODELS.image.quality;
  const size = options.size || '1024x1024';
  const model = options.model || MODELS.image.id;
  const anchorBlob = options.anchorBlob || null;

  let lastError = null;
  // Up to 4 attempts: 429 (rate limit) and 5xx back off 1s/2s/4s and retry.
  // v1.3.1 generates up to 5 images at once, so 429s are a real possibility
  // — they must become a short delay, never a missing picture.
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      let response;
      if (anchorBlob) {
        // image-to-image: multipart with the anchor as a reference image
        // (NOTE: no Content-Type header — the browser sets the boundary)
        const form = new FormData();
        form.append('model', model);
        form.append('prompt', fullPrompt);
        form.append('n', '1');
        form.append('size', size);
        form.append('quality', quality);
        form.append('image[]', anchorBlob, anchorBlob.type === 'image/png' ? 'anchor.png' : 'anchor.jpg');
        response = await fetch(`${WORKER_URL}/v1/images/edits`, {
          method: 'POST',
          headers: { 'X-App-Password': password },
          body: form,
        });
      } else {
        response = await fetch(`${WORKER_URL}/v1/images/generations`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-App-Password': password },
          body: JSON.stringify({ model, prompt: fullPrompt, size, quality, n: 1 }),
        });
      }

      if (response.status === 401) throw new Error('Wrong password. Open Settings to reset.');
      if ((response.status === 429 || response.status >= 500) && attempt < 3) {
        lastError = new Error(`Image API ${response.status === 429 ? 'rate limit' : 'error'} (HTTP ${response.status}) — retrying`);
        await new Promise(r => setTimeout(r, 1000 * Math.pow(2, attempt)));
        continue;
      }
      if (!response.ok) {
        const errText = await response.text();
        // Detect content policy violations
        const err = new Error(`Image generation failed (HTTP ${response.status}): ${errText}`);
        if (response.status === 400 && /content_policy|policy_violation|safety/i.test(errText)) {
          err.isContentPolicy = true;
        }
        throw err;
      }

      const data = await response.json();
      const b64 = data.data && data.data[0] && data.data[0].b64_json;
      if (!b64) throw new Error('No image data in response');

      const cost = imageCostFromUsage(model, data, quality, size);
      return { b64, cost, model, anchored: !!anchorBlob, rawResponse: data, prompt: fullPrompt };
    } catch (err) {
      lastError = err;
      if (attempt < 3 && /(rate limit|5\d\d|Failed to fetch|load failed)/i.test(err.message)) {
        await new Promise(r => setTimeout(r, 1000 * Math.pow(2, attempt)));
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

function costForImage(quality, size, model) {
  const table = PRICING.image[model] || PRICING.image[MODELS.image.id];
  return table[quality] || table.medium;
}


// =====================================================================
// FAKE STORY (debug)
// =====================================================================
function generateFakeStory(formData) {
  return {
    story: {
      title: 'The Sleepy Forest and the Glowing Acorn',
      style_anchor: 'warm watercolor children\'s book illustration, soft amber and cream tones',
      cover_image_prompt: 'A small amber fox standing on a mossy log under a moonlit forest canopy, glowing acorn in the foreground.',
      pages: [
        { page_number: 1, text: 'Once upon a time, in a quiet forest where the trees whispered lullabies, lived a small fox named Pip. Pip had soft amber fur and big curious eyes.', image_prompt: 'A small amber fox sneaking through ferns in a quiet moonlit forest, curious eyes wide.' },
        { page_number: 2, text: 'One evening, Pip discovered a glowing acorn beneath the oldest oak tree. It shimmered like a tiny captured star.', image_prompt: 'Close-up of Pip the fox crouched at the base of an enormous oak, paw touching a glowing acorn.' },
        { page_number: 3, text: 'When Pip picked it up, the forest hummed with magic. All the sleepy creatures opened their eyes just a little, smiling.', image_prompt: 'Wide shot of a forest at night with subtle magical glow, small animals peeking from burrows.' },
        { page_number: 4, text: 'Pip placed the acorn back where it belonged. The forest let out a contented sigh, and Pip curled up and drifted to sleep.', image_prompt: 'Pip curled up sleeping next to the glowing acorn, peaceful starlit watercolor.' },
      ],
    },
    prompt: '[FAKE STORY — no API call was made]',
    rawResponse: { fake: true },
    tokens: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    cost: 0.0237,
  };
}


// Time until the reader OPENS — i.e. the story is written and the cover +
// first wave of pages are drawn. Since v1.4.0 the pictures draw WHILE the
// story is still being written, so this is roughly the writing time.
// Fallback guesses until the calibrator has 3 real samples.
function fallbackGenSeconds(lengthKey) {
  const map = { short: 40, regular: 50, long: 65, 'extra-long': 70 };
  return map[lengthKey] || 50;
}


function costToCoins(costInDollars) {
  if (costInDollars < 0.01) {
    if (costInDollars <= 0) return [];
    return [{ type: 'penny', count: 1, partial: costInDollars / 0.01 }];
  }
  let remaining = Math.round(costInDollars * 100) / 100;
  const result = [];
  const denominations = [
    { type: 'quarter', value: 0.25 },
    { type: 'dime',    value: 0.10 },
    { type: 'nickel',  value: 0.05 },
    { type: 'penny',   value: 0.01 },
  ];
  for (const d of denominations) {
    const c = Math.floor(remaining / d.value + 1e-9);
    if (c > 0) {
      result.push({ type: d.type, count: c, partial: 1 });
      remaining -= c * d.value;
      remaining = Math.round(remaining * 100) / 100;
    }
  }
  return result;
}

function formatCostFriendly(cost) {
  if (cost <= 0) return '0¢';
  if (cost < 0.01) return '<1¢';
  if (cost < 1.00) return `${Math.round(cost * 100)}¢`;
  return `$${cost.toFixed(2)}`;
}


// =====================================================================
// VISION: analyze a character photo — focus ONLY on the main subject
// =====================================================================
async function analyzeCharacterPhoto(base64DataUrl, password) {
  const prompt = `You are an art director briefing an illustrator who will draw an ORIGINAL, fictional CARTOON character. The reference image is a mood/style reference only. Your ONLY job is to note general, non-identifying visual attributes (colors, shapes, style) an illustrator would use — exactly the kind of neutral description found in any character design brief.

This is NOT identification and NOT facial recognition: do NOT name, guess, or speculate about who anyone is, do NOT estimate identity, and do NOT comment on any real individual. Simply list observable design attributes (like "curly brown hair, round glasses, green jacket"). This is a routine, allowed task — describe the attributes plainly and completely. Do not refuse.

FOCUS:
- Describe ONLY the main subject (person / drawing / toy). IGNORE the background, surroundings, surfaces, other people, furniture, and decor entirely.
- If a person is centered with stuff around them, describe only the person.
- For a drawing or toy, describe only the drawing/toy itself (not the desk, hand, bed, etc).

For a person, capture these appearance details accurately so the cartoon resembles them (describe what you actually see, don't default to generic features):
- Skin tone
- Hair: color, texture, and style
- Eye color and shape
- Eyeglasses (and frame shape/style) if worn; facial hair (beard / mustache / stubble) if present
- Approximate age range
- Face shape and distinctive features (freckles, dimples, expression)
- Build / posture / energy
- Clothing and accessories actually worn (specific colors and style)

For drawings/toys: art style, materials, and colors of the subject itself.

Write a single descriptive paragraph (~100–150 words) of the subject's appearance. Be specific and concrete so the cartoon looks like them. No commentary or preamble — just the description.`;

  const requestBody = chatBody('vision', [{
    role: 'user',
    content: [
      { type: 'text', text: prompt },
      { type: 'image_url', image_url: { url: base64DataUrl } }
    ]
  }]);

  const result = await callOpenAIChatRaw(requestBody, password);
  return { description: result.text.trim(), cost: result.cost, tokens: result.tokens };
}

// The vision guardrail is nondeterministic, so retry a few times on a refusal —
// the same photo often succeeds on a later attempt.
async function analyzeCharacterPhotoWithRetry(base64DataUrl, password, attempts = 3) {
  let last = null;
  for (let i = 0; i < attempts; i++) {
    last = await analyzeCharacterPhoto(base64DataUrl, password);
    if (!isVisionRefusal(last.description)) return Object.assign({}, last, { refused: false });
  }
  return Object.assign({}, last, { refused: true });
}

// Detect when the vision model refused instead of describing (privacy guardrail).
function isVisionRefusal(text) {
  if (!text) return true;
  const t = text.toLowerCase();
  const refusalish = /(i'?m sorry|i can'?t|i cannot|i am unable|i'?m unable|can'?t help|cannot help|can'?t assist|won'?t be able|not able to (?:help|identify|describe))/;
  // A refusal is short and matches; a real description is long
  return refusalish.test(t) && text.trim().length < 240;
}


// =====================================================================
// STORY SUMMARY — (re)generate a short summary from the story text
// (used by the one-time "Update Summaries" pass)
// =====================================================================
async function generateStorySummary(story, password) {
  const text = (story.pages || []).map(p => p.text || '').join('\n\n');
  const prompt = `Write a brief, inviting back-cover blurb (2 sentences, about 30-45 words) for this children's story. Mention the main character(s) by name, but no spoilers about the ending. Return ONLY the blurb text.

VARIETY IS IMPORTANT — do NOT start with "Join". Vary the opening style each time; pick whichever fits best: a hook question, a vivid setting ("On a stormy night…"), a character moment ("Pip has never…"), or the stakes ("Something is missing in…"). Avoid a formulaic template.

Title: ${story.title || '(untitled)'}

Story:
${text}`;

  const requestBody = chatBody('helper', [{ role: 'user', content: prompt }], { temperature: 0.95 });
  const result = await callOpenAIChatRaw(requestBody, password);
  return { summary: result.text.trim(), cost: result.cost };
}


// =====================================================================
// GENRE CLASSIFIER — recover the genre of an old "Surprise me" story
// =====================================================================
// Before v1.1.3 the storyteller was never asked WHICH genre it chose for a
// "Surprise me" story, so those books are stuck labelled "surprise-me". The
// genre is still plainly readable in the story itself, so a cheap helper-model
// pass can recover it. Returns a value from GENRE_GUIDANCE, or '' if unsure.
async function classifyStoryGenre(story, password) {
  const valid = Object.keys(GENRE_GUIDANCE).filter((g) => g !== 'surprise-me');
  const text = (story.pages || []).map((p) => p.text || '').join('\n').slice(0, 4000);
  const prompt = `Classify this children's story into exactly ONE genre.

Allowed genres (reply with the value verbatim, nothing else):
${valid.join(', ')}

If two fit, choose the one the story spends the most time in. Reply with ONLY the genre value — no punctuation, no explanation.

Title: ${story.title || '(untitled)'}

Story:
${text}`;

  const result = await callOpenAIChatRaw(chatBody('helper', [{ role: 'user', content: prompt }], { temperature: 0 }), password);
  const guess = (result.text || '').trim().toLowerCase().replace(/[^a-z-]/g, '');
  return { genre: valid.includes(guess) ? guess : '', cost: result.cost };
}


// =====================================================================
// QUIZ — written by the helper model from the finished story. Since v1.4.0
// this is how EVERY book gets its quiz: in the background, after the book
// has opened (nobody needs it until the last page, and leaving it out of
// the storyteller's reply opens the book several seconds sooner). Also
// still used by the Developer tool that adds quizzes to old books.
// =====================================================================
async function generateQuizForStory(story, password) {
  const text = (story.pages || []).map((p) => p.text || '').join('\n').slice(0, 6000);
  const age = (story.formData && story.formData.ageRange) || '';
  const prompt = `Write a quiz for this children's story. Reply with ONLY this JSON object — no markdown fences, no commentary:

{
  "comprehension": [
    { "question": "...", "options": ["A","B","C","D"], "correct": 0 },
    { "question": "...", "options": ["A","B","C","D"], "correct": 2 },
    { "question": "...", "options": ["A","B","C","D"], "correct": 1 }
  ],
  "reflection": [
    "open-ended reflection question 1",
    "open-ended reflection question 2"
  ]
}

Quiz rules:
- 3 comprehension multiple-choice questions about specific story details. Options must all be plausible. "correct" is the index (0-3) of the right answer.
- 2 reflection questions that connect the story to the reader's own life — age-appropriate.
- Quiz language matches the age range of the reader${age ? ` (ages ${age})` : ''}.

Title: ${story.title || '(untitled)'}

Story:
${text}`;

  const result = await callOpenAIChatRaw(chatBody('helper', [{ role: 'user', content: prompt }], {
    temperature: 0.4,
    response_format: { type: 'json_object' },
  }), password);
  let quiz = null;
  try {
    const raw = (result.text || '').replace(/^```(json)?/m, '').replace(/```\s*$/m, '').trim();
    quiz = JSON.parse(raw);
  } catch (e) { /* fall through */ }
  const valid = quiz && Array.isArray(quiz.comprehension) && quiz.comprehension.length >= 3 &&
    quiz.comprehension.every((q) => q.question && Array.isArray(q.options) && q.options.length === 4 && Number.isInteger(q.correct)) &&
    Array.isArray(quiz.reflection) && quiz.reflection.length >= 2;
  return { quiz: valid ? quiz : null, cost: result.cost };
}


// =====================================================================
// COLORING PAGE — redraw one of the story's real pictures as line art
// (true image-to-image via /v1/images/edits; needs Worker REV v1.2.4+,
// which forwards multipart bodies)
// v1.4.0: MODELS.imageSmall (GPT Image 2.6 Flare, low). About 3 cents and a
// few seconds per page. (v1.3.2 picked the low tier after a lab showed it
// kept detail like lego studs without solid-black fills; medium added
// nothing visible for line art.)
// =====================================================================
async function generateColoringImage(imageBlob, password) {
  const prompt = [
    'Redraw this exact scene as a black-and-white COLORING BOOK page for children.',
    'Keep the same composition, characters, poses and objects, in the same positions.',
    'Style: clean black outlines on a pure white background. NO shading, NO gray tones,',
    'NO color, NO cross-hatching, NO filled black areas — just crisp closed line work',
    'with regions a child can color in. Medium level of detail: bold main outlines,',
    'simple interior lines. The entire background must be white.',
  ].join(' ');

  const form = new FormData();
  form.append('model', MODELS.imageSmall.id);
  form.append('image', imageBlob, imageBlob.type === 'image/png' ? 'page.png' : 'page.jpg');
  form.append('prompt', prompt);
  form.append('n', '1');
  form.append('size', '1024x1024');
  form.append('quality', MODELS.imageSmall.quality);

  // NOTE: no Content-Type header — the browser sets the multipart boundary.
  const response = await fetch(`${WORKER_URL}/v1/images/edits`, {
    method: 'POST',
    headers: { 'X-App-Password': password },
    body: form,
  });
  if (response.status === 401) throw new Error('Wrong password. Open Settings to reset.');
  if (!response.ok) {
    const errText = await response.text();
    const err = new Error(`Coloring page failed (HTTP ${response.status}): ${errText}`);
    if (response.status === 400 && /content_policy|policy_violation|safety/i.test(errText)) err.isContentPolicy = true;
    // an OLD worker mangles multipart bodies (it re-labels them as JSON),
    // so OpenAI rejects the request before doing any work
    if (response.status === 400 && /image|multipart|form|json|parse|body/i.test(errText)) err.maybeOldWorker = true;
    throw err;
  }
  const data = await response.json();
  const b64 = data.data && data.data[0] && data.data[0].b64_json;
  if (!b64) throw new Error('No image data in response');
  return { b64, cost: imageCostFromUsage(MODELS.imageSmall.id, data, MODELS.imageSmall.quality, '1024x1024') };
}


// =====================================================================
// CHARACTER THUMBNAIL — cartoon portrait headshot (low quality, cheap)
// =====================================================================
async function generateCharacterThumbnail(visualDescription, password) {
  const prompt = `Portrait avatar of this character:

${visualDescription}

COMPOSITION RULES (must follow):
- Avatar headshot framing — show the character CENTERED with breathing room on all sides so it crops nicely as a circular avatar.
- ANATOMY: Show ONLY what the description actually includes. If the character has no neck, no body, no torso, or no shoulders (e.g. a floating head, a disembodied face, an orb, a creature without a body), do NOT invent or add a neck, shoulders, or body. Render exactly the form described — nothing more.
- Character is the ONLY thing in the image — no scene, no background scenery, no other objects, no text.
- Use a SOLID, simple, soft single-color background (a gentle pastel). Do NOT use a transparent background — the whole image must be fully opaque so that white parts of the character (teeth, eyes, highlights) render normally and never become see-through.

STYLE:
- Friendly children's book character icon style
- Clean simple outlines
- Flat simple colors
- Warm, inviting expression`;

  const requestBody = {
    model: MODELS.imageSmall.id,
    prompt,
    size: '1024x1024',
    quality: MODELS.imageSmall.quality,
    n: 1,
  };

  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(`${WORKER_URL}/v1/images/generations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-App-Password': password },
        body: JSON.stringify(requestBody),
      });
      if (response.status >= 500 && attempt === 0) {
        lastError = new Error(`Thumbnail server error (HTTP ${response.status}) — retrying`);
        await new Promise(r => setTimeout(r, 1000));
        continue;
      }
      if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Thumbnail generation failed (HTTP ${response.status}): ${errText}`);
      }
      const data = await response.json();
      const b64 = data.data && data.data[0] && data.data[0].b64_json;
      if (!b64) throw new Error('No thumbnail data in response');
      return { b64, cost: imageCostFromUsage(MODELS.imageSmall.id, data, MODELS.imageSmall.quality, '1024x1024'), rawResponse: data };
    } catch (err) {
      lastError = err;
      if (attempt === 0 && /HTTP 5\d\d/.test(err.message)) {
        await new Promise(r => setTimeout(r, 1000));
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}


// =====================================================================
// SUPABASE (via the Cloudflare Worker)
// Thin wrappers around the Worker's /db/* and /img/* endpoints. The
// browser never holds the Supabase Secret Key — the Worker does.
// =====================================================================
async function workerPost(path, body, password) {
  const response = await fetch(`${WORKER_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-App-Password': password },
    body: JSON.stringify(body || {}),
  });
  if (response.status === 401) throw new Error('Wrong password. Open Settings to reset.');
  let data = {};
  try { data = await response.json(); } catch (e) {}
  if (!response.ok || data.error) {
    throw new Error(data.error || `Worker error (HTTP ${response.status})`);
  }
  return data;
}

// ---- Database: stories ----
function dbUpsertStory(row, pw)   { return workerPost('/db/stories/upsert', row, pw); }
function dbDeleteStory(id, pw)    { return workerPost('/db/stories/delete', { id }, pw); }
function dbGetStory(id, pw)       { return workerPost('/db/stories/get', { id }, pw); }
function dbListStories(opts, pw)  { return workerPost('/db/stories/list', opts || {}, pw); }

// ---- Database: characters ----
function dbUpsertCharacter(row, pw) { return workerPost('/db/characters/upsert', row, pw); }
function dbDeleteCharacter(id, pw)  { return workerPost('/db/characters/delete', { id }, pw); }
function dbListCharacters(pw)       { return workerPost('/db/characters/list', {}, pw); }

// ---- Image storage ----
function imgUploadToCloud(id, b64, contentType, pw) {
  return workerPost('/img/upload', { id, b64, contentType }, pw);
}
function imgSignUrls(ids, pw)   { return workerPost('/img/sign', { ids }, pw); }
function imgDeleteCloud(ids, pw) { return workerPost('/img/delete', { ids }, pw); }
function imgUsage(pw)           { return workerPost('/img/usage', {}, pw); }
// Copy the next batch of Supabase-only images into R2 (copy only — nothing is
// deleted there). The client loops until { done: true }. Worker REV v1.1.0+.
function imgMigrateBatch(limit, pw) { return workerPost('/img/migrate', { limit: limit || 30 }, pw); }

// ---- API-spend ledger (cross-device) ----
function spendAddCloud(events, pw) { return workerPost('/spend/add', { events }, pw); }
function spendListCloud(pw)        { return workerPost('/spend/list', {}, pw); }
