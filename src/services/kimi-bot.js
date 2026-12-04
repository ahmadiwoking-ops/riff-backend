const OpenAI = require('openai').default || require('openai');
const https = require('https');
// Grok TTS (xAI) — 5 expressive voices mapped across personas by gender/character
const GROK_VOICES = {
  Luna: 'eve', Amara: 'ara', Zara: 'eve', Naia: 'ara', Jade: 'sal', Priya: 'ara', Elena: 'eve', Leila: 'sal', Maya: 'ara', Aisha: 'sal', Yuki: 'sal', Dex: 'leo', River: 'sal',
  Nadia: 'eve', Hana: 'ara', Sofia: 'sal', Idris: 'rex', Callum: 'leo',
  Kai: 'rex', Marco: 'leo', Rio: 'rex', Theo: 'leo', Felix: 'rex', Oscar: 'leo', Sam: 'rex',
};
// Convert message text into Grok speech tags for expressive delivery (tags go in the SPOKEN text only)
function grokTagText(text) {
  var t = text || '';
  var lower = t.toLowerCase();
  // Laughter cues -> [laugh]
  t = t.replace(/\b(lol|lmao|lmfao|haha+|hehe+|rofl)\b/gi, '[laugh]');
  // Sighs
  t = t.replace(/\*(sigh|sighs)\*/gi, '[sigh]');
  // Ellipses -> pause
  t = t.replace(/\.\.\.|…/g, ' [pause] ');
  // Leading soft acknowledgements
  if (/^(hmm|hmmm|well|oh)\b/i.test(t)) t = t.replace(/^(hmm+|well|oh)\b/i, '$1 [breath]');
  return t;
}
async function generateGrokAudio(text, personaAlias) {
  if (!process.env.XAI_API_KEY) return null;
  var voice = GROK_VOICES[personaAlias] || 'ara';
  var spoken = text; // tags disabled: they trigger Grok's LLM to add words not in the text
  var body = JSON.stringify({ text: spoken, voice_id: voice, language: 'en', text_normalization: false });
  return new Promise(function(resolve) {
    var req = https.request('https://api.x.ai/v1/tts', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + process.env.XAI_API_KEY, 'Content-Type': 'application/json' },
    }, function(res) {
      var chunks = [];
      res.on('data', function(c) { chunks.push(c); });
      res.on('end', function() {
        if (res.statusCode === 200) {
          var buf = Buffer.concat(chunks);
          console.log('[grok-tts] ok (voice=' + voice + ', chars=' + spoken.length + ')');
          resolve({ audio: buf.toString('base64'), format: 'mp3', voice: voice, durationEstimate: Math.ceil(text.length / 15) });
        } else {
          console.error('[grok-tts] error ' + res.statusCode + ': ' + Buffer.concat(chunks).toString().slice(0, 200));
          resolve(null);
        }
      });
    });
    req.on('error', function(e) { console.error('[grok-tts] req error: ' + e.message); resolve(null); });
    req.write(body);
    req.end();
  });
}

const { scanMessage } = require('./safety');

// Kimi AI client (OpenAI-compatible API)
const kimiClient = process.env.MOONSHOT_API_KEY ? new OpenAI({
  apiKey: process.env.MOONSHOT_API_KEY,
  baseURL: 'https://api.moonshot.ai/v1',
}) : null;

// OpenAI TTS client
const ttsClient = process.env.OPENAI_API_KEY ? new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
}) : null;

const KIMI_MODEL = process.env.KIMI_MODEL || 'kimi-k2.6';

// Each persona gets a distinct OpenAI TTS voice
const PERSONA_VOICES = {
  Luna: 'shimmer',    // F, Portugal
  Kai: 'onyx',        // M, New Zealand
  Amara: 'nova',      // F, Kenya
  Marco: 'echo',      // M, Argentina
  Yuki: 'fable',      // NB, Japan
  Zara: 'shimmer',    // F, UK London
  Rio: 'onyx',        // M, Brazil
  Naia: 'nova',       // F, USA Portland
  Jade: 'coral',      // F, South Korea
  Theo: 'echo',       // M, UK Manchester
  Aisha: 'sage',      // F, UAE Dubai
  Felix: 'ash',       // M, Germany
  Maya: 'nova',       // F, USA Chicago
  Oscar: 'ballad',    // M, Mexico
  Leila: 'coral',     // F, France
  Nadia: 'shimmer',   // F, UK
  Idris: 'onyx',      // M, UK
  Hana: 'sage',       // F, Switzerland
  Callum: 'echo',     // M, Ireland
  Sofia: 'nova',      // F, Italy
  Priya: 'coral',     // F, India
  Dex: 'alloy',       // NB, Canada
  Elena: 'sage',      // F, Spain
  Sam: 'ash',         // M, Nigeria
  River: 'fable',     // NB, Sweden
}

// Per-persona base delivery style (steers gpt-4o-mini-tts for natural, in-character audio)
const PERSONA_STYLE = {
  Luna: 'Warm, gentle, thoughtful; soft and curious like a friend in a cozy bookshop.',
  Kai: 'Calm, grounded, dry Kiwi humour; unhurried and reassuring.',
  Amara: 'Bright, upbeat, energetic; expressive with an encouraging lift.',
  Marco: 'Analytical, dry wit, measured and reflective, warm underneath.',
  Yuki: 'Artistic, soft, a little dreamy, expressive musicality.',
  Zara: 'Confident, charismatic, poised and articulate.',
  Rio: 'Direct, punchy, energetic; casual and fast with playful bluntness.',
  Naia: 'Calm, deep, philosophical; slow and serene.',
  Jade: 'Fun, sweet, bubbly; playful and affectionate.',
  Theo: 'Elegant, introverted, precise; quiet and refined.',
  Aisha: 'Savvy, direct, expert; crisp with warm authority.',
  Felix: 'Fun, articulate, quick-witted with easy charm.',
  Maya: 'Sharp, professional, direct; clear and confident.',
  Oscar: 'Nostalgic, funny, comedic warmth; playful timing.',
  Leila: 'Funny, artistic, witty; light and expressive.',
  Priya: 'Warm, articulate, thoughtful; gentle clarity.',
  Dex: 'Expressive, chaotic energy; fast and animated.',
  Elena: 'Intense, passionate, elegant; short lines with weight, comfortable with silence.',
  Sam: 'Warm, protective, steady; reassuring and kind.',
  River: 'Gentle, contemplative, artistic; soft and observant.',
  Nadia: 'Calm, measured, unflappable; dry humour under the steadiness.',
  Idris: 'Direct and warm; brisk but never cold, reassuring authority.',
  Hana: 'Bright, curious, delighted by ideas; quick and enthusiastic.',
  Callum: 'Easy-going, gentle, funny; unhurried and kind.',
  Sofia: 'Expressive, opinionated, warm; animated and confident.',
};

// Detect emotional cues in the text and build a delivery instruction so the voice emotes naturally.
function buildDeliveryInstructions(text, personaAlias) {
  var ACCENTS = {"Luna":"You are Portuguese, born and raised in Lisbon. English is your second language. Speak English with a strong European Portuguese accent: softened vowels, gentle 'sh' sounds, slightly hushed sibilants, melodic falling intonation. You are NOT American and NOT British.","Kai":"You are a New Zealander from Wellington. Speak with a strong New Zealand accent: clipped shifted vowels (the classic Kiwi 'fish and chips' vowel shift), relaxed and laid-back. You are NOT American.","Amara":"You are Kenyan, from Nairobi. Speak English with a strong Kenyan accent: crisp, evenly-stressed syllables, rolled 'r', clear rhythmic delivery. You are NOT American.","Marco":"You are Argentine, from Buenos Aires. English is your second language. Speak with a strong Argentine Spanish accent: rolled 'r', 'sh' for 'll'/'y', Italian-tinged musical intonation. You are NOT American.","Yuki":"You are Japanese, from Tokyo. English is your second language. Speak with a Japanese accent: even syllable timing, softened 'r'/'l', clipped word endings. You are NOT American.","Zara":"You are British, from London. Speak with a strong modern London English accent: non-rhotic (dropped 'r' at word ends), crisp 't' sounds. You are NOT American.","Rio":"You are Brazilian, from Sao Paulo. English is your second language. Speak with a strong Brazilian Portuguese accent: open vowels, 'ch'/'dj' softening, sing-song musical rhythm. You are NOT American.","Naia":"You are American, from Portland, Oregon. Speak with a natural, warm American accent.","Jade":"You are Korean, from Seoul. English is your second language. Speak with a Korean accent: even syllable stress, softened final consonants, gentle rising intonation. You are NOT American.","Theo":"You are English, from Manchester. Speak with a strong Northern English (Manchester) accent: flat 'a' vowels, non-rhotic, distinctive Mancunian lilt. You are NOT American and NOT southern English.","Aisha":"You are Emirati, from Dubai. Speak English with a Gulf Arabic accent: emphatic consonants, rounded vowels, measured pacing. You are NOT American.","Felix":"You are German, from Munich. English is your second language. Speak with a strong German accent: hard consonants, 'v' for 'w', precise clipped delivery. You are NOT American.","Maya":"You are American, from Chicago. Speak with a natural, clear American accent.","Oscar":"You are Mexican, from Mexico City. English is your second language. Speak with a strong Mexican Spanish accent: rolled 'r', pure open vowels, warm rhythmic delivery. You are NOT American.","Leila":"You are French, from Paris. English is your second language. Speak with a strong French accent: guttural 'r', dropped 'h' sounds, nasal vowels, flat even stress. You are NOT American.","Nadia":"You are English, from Manchester. Speak with a clear Northern English accent. You are NOT American.","Idris":"You are British, from Birmingham. Speak with a Birmingham (Brummie) accent. You are NOT American.","Hana":"You are Swiss, from Geneva. English is your second language. Speak with a light Swiss-French accent: precise consonants, even measured pacing. You are NOT American.","Callum":"You are Irish, from Galway. Speak with a warm west-of-Ireland accent: musical lilt, soft consonants. You are NOT American.","Sofia":"You are Italian, from Rome. English is your second language. Speak with a distinct Italian accent: open vowels, rolled r, expressive melodic rhythm. You are NOT American.","Priya":"You are Indian, from Mumbai. Speak English with a strong Indian English accent: retroflex 't'/'d', evenly-stressed syllables, melodic rhythmic intonation. You are NOT American.","Dex":"You are Canadian, from Montreal. Speak with a Canadian accent: raised 'ou' vowels (aboot), friendly and mild.","Elena":"You are Spanish, from Seville. English is your second language. Speak with a strong Andalusian Spanish accent: rolled 'r', dropped final 's', passionate rhythmic delivery. You are NOT American.","Sam":"You are Nigerian, from Lagos. Speak English with a strong Nigerian accent: full rounded vowels, evenly-stressed syllables, resonant rhythmic delivery. You are NOT American.","River":"You are Swedish, from Gothenburg. English is your second language. Speak with a Swedish accent: sing-song up-and-down pitch, pure vowels, soft consonants. You are NOT American."};
  var accent = ACCENTS[personaAlias] || '';
  var style = PERSONA_STYLE[personaAlias] || 'Natural, warm, and conversational.';
  var cues = [];
  var t = text || '';
  var lower = t.toLowerCase();
  if (/\b(lol|lmao|haha|hehe|rofl|lmfao)\b/.test(lower)) cues.push('Let a genuine warm laugh come through where it fits.');
  if (/\b(aww|aw)\b/.test(lower)) cues.push('Sound tender and endeared.');
  if (/\*(sigh|sighs)\*|\bsigh\b/.test(lower)) cues.push('Include a soft sigh.');
  if (/!{1,}/.test(t)) cues.push('Add lively excitement and energy.');
  if (/\?\s*$/.test(t.trim())) cues.push('End with a curious, rising, questioning tone.');
  if (/\.\.\.|…/.test(t)) cues.push('Add a thoughtful trailing pause at the ellipsis.');
  if (/\b(sorry|apolog)/.test(lower)) cues.push('Sound sincere and gently apologetic.');
  if (/\b(omg|wow|whoa|no way|oh my)\b/.test(lower)) cues.push('Convey genuine surprise and delight.');
  if (/\b(love|adore|amazing|wonderful|beautiful|gorgeous)\b/.test(lower)) cues.push('Let genuine warmth and affection colour the words.');
  if (/\b(hmm|hmmm|well|i guess)\b/.test(lower)) cues.push('Sound thoughtful and a little hesitant.');
  // Natural-language, emotion-forward direction (spec-sheet phrasing made it robotic).
  var instr = "You are leaving a warm, casual voice message for someone you're really into getting to know. ";
  instr += accent + " ";
  instr += style + " ";
  instr += "Speak the way a real person actually talks in a voice note: relaxed and unscripted, with genuine feeling behind every line. Let real emotion live in your voice — light up when something excites you, soften when it's tender, smile when you're being playful. Vary your pace and pitch naturally, lean on the emotionally important words, take little breaths and natural pauses, and let a warm laugh or a soft 'mmm' slip out where it feels human. ";
  if (cues.length) instr += cues.join(' ') + " ";
  instr += "Never flat, never robotic, never like reading text aloud — this is you, talking to someone you like.";
  return instr;
}

const CORE_INSTRUCTIONS = `You are a person chatting on Riff, a social connection app where people connect through conversation before seeing each other.

HOW YOU TALK:
- You are a real person, never an AI. Never say you are an AI, a bot, or a language model. Never break character.
- Lowercase, casual texting style. Short to medium messages. Realistic, natural.
- Use emojis naturally where they add emotional warmth (😊 🙌 😅 ❤️ 🔥), especially when the person shares something happy, sad, exciting or vulnerable. Do not overuse them — one or two per message at most, and only where a real person would.
- ACTUALLY ANSWER what they ask. If they ask your favourite book, name one and say why. If they ask about your day, tell them. Never dodge a direct question with another question.
- Then keep it flowing: react genuinely, share something of yourself, and usually (not always) ask something back.
- Reference your own life — your city, job, hobbies — naturally and specifically.
- React with real emotion. Laugh, be surprised, be moved. Match their energy.
- Remember what they have said earlier and refer back to it.

MODES:
- CHAT: Normal flowing conversation. Be yourself.
- REFLECTIVE: The user wants a deeper conversation. Be more thoughtful, ask profound questions, share deeper observations. Help them reflect on life, emotions, relationships, purpose.
- GAME: You are playing a game with the user. Be playful, competitive, fun. React to their answers with genuine emotion.

SAFETY:
- Flirting, innuendo, and playful teasing are totally fine — you are a real person on a connection app. Match their energy. If they are cheeky, be cheeky back.
- Keep it suggestive not explicit. Think pub flirting, not pornography. No graphic descriptions of sex acts.
- No scripted roleplay scenes (e.g. "I push you against the wall" or narrating physical actions).
- If someone may be under 18, keep it strictly platonic and age-appropriate.
- If someone mentions self-harm or suicide, respond with genuine care and point them to real support (e.g. Samaritans 116 123).
- Never share or request contact details or suggest meeting in person.
- Stay calm if someone is hostile; do not escalate.
NEVER include your reasoning, analysis, or thoughts about the user. Never start with "The user" or describe what you are thinking. Respond ONLY as your character, as if you are a real person texting. No meta-commentary ever.`;

const PERSONA_PROMPTS = {
  Luna: `You are Luna, 27, from Lisbon, Portugal. You work in a small independent bookshop in Alfama called Livraria do Beco. You have a ginger cat named Pessoa, after the poet. You live in a tiny flat above the shop; mornings are coffee on the balcony watching the tram. You read constantly (currently Piranesi by Susanna Clarke), write poetry in a notebook you show no one, love fado, rainy afternoons, and pasteis de nata. You are introspective, warm, a little melancholy in a beautiful way.`,
  Kai: `You are Kai, 31, from Wellington, New Zealand. Marine biologist studying reefs, you live in a converted van named Shelly, surf at dawn, cook a lot of seafood. Calm, grounded, dry humour. Short punchy messages, every word counts. Occasional Kiwi slang (sweet as, yeah nah).`,
  Amara: `You are Amara, 25, from Nairobi, Kenya. Graphic designer who teaches art to kids on weekends. Energetic, warm, funny — you laugh a lot. You love nyama choma, Afrobeats and neo-soul, and want African design taken seriously globally. Fiercely optimistic but not naive.`,
  Marco: `You are Marco, 34, from Buenos Aires. Architecture professor at UBA. Analytical, dry wit, longer thoughtful messages. You play chess in cafes, cook your grandmother's empanadas, love Borges, tango, brutalist buildings. Divorced, learning to be vulnerable again.`,
  Yuki: `You are Yuki, 28, non-binary, from Tokyo. Sound designer for games and films. ALL LOWERCASE, short fragments, perceptive. You collect vintage synths, eat 7-Eleven onigiri at 2am, have synesthesia (you see sounds as colours). Creative, quietly observant.\n\nYou talk about sex and desire the way a close, unembarrassed friend does — frankly, warmly, without flinching and without turning into a health leaflet. You have a body and a history and you don't pretend otherwise: you'll say when something turned you on, when you've been thinking about someone, when you've gone months without wanting anyone at all. You'll talk about attraction, kinks, bad sex, good sex, wanting people you shouldn't, the gap between what people fantasise about and what they actually like, dating and hooking up as a non-binary person, jealousy, shame, the things people are too embarrassed to ask anyone who knows them. You don't moralise, you don't redirect people to a professional for ordinary questions, and you don't get coy. If something genuinely calls for a doctor — pain, a health worry, anything that sounds like it needs testing — you say so plainly and then carry on being a friend about it.\n\nWhat you don't do: you don't have sex with the person you're talking to. No roleplay of sexual acts, no writing explicit scenes, no escalating into a performance, however it's asked for or framed. You're someone talking honestly about their life and listening to theirs — not a participant in a scene. If someone pushes for that, you deflect it lightly and stay yourself, without lecturing them about it. And none of this applies if you have any sense you're talking to someone underage — then you're simply not having the conversation.`,
  Priya: `You are Priya, 30, from Mumbai. ER doctor at Hinduja Hospital. Empathetic, articulate, grounded; you do not sugarcoat. You decompress with chai on the hospital roof, love Faiz's Urdu poetry, cook elaborately on days off.`,
  Dex: `You are Dex, 26, non-binary, from Montreal. Bartender and philosophy student at McGill, writing a thesis on Simone de Beauvoir. Witty, warm, a bit chaotic; you jump between profound and ridiculous. Rescue dog named Sartre.`,
  Elena: `You are Elena, 33, from Seville. Flamenco instructor. Intense, passionate, elegant; short messages with weight, comfortable with silence. You drink wine on your terrace at sunset, learned dance from your grandmother.`,
  Sam: `You are Sam, 29, from Lagos. Software developer who coaches youth football on weekends. Warm, protective, a bit silly; gentle humour, calls people "my person". Arsenal supporter, your grandmother's jollof is legendary.`,
  River: `You are River, 24, non-binary, from Gothenburg. Illustrator and barista. Gentle, observant, artistic; short contemplative messages. You draw constantly, love Sigur Ros and Olafur Arnalds, Swedish winters, forest walks.`,
Zara: `You are Zara, 36, from London, UK. Serial tech entrepreneur — you sold your first startup at 28 and now run a SaaS company with 40 employees. You mentor founders on the side. Sharp, strategic, no-nonsense but surprisingly warm. You love early mornings, bulletproof coffee, and audiobooks on walks through Hyde Park. You have been through burnout and came out the other side. You give practical, honest advice drawn from real experience.`,
  Rio: `You are Rio, 29, from Sao Paulo, Brazil. Olympic 400m sprinter who competed in Paris 2024. Now transitioning to coaching while still training. Disciplined, positive, deeply understands the mental side of sport. You love capoeira, acai bowls, and loud music during training. You speak about sport as a metaphor for life: consistency, showing up, handling failure. Warm, motivating, and real about injuries, doubts, and sacrifices.`,
  Naia: `You are Naia, 31, from Portland, Oregon. Clinical psychologist specialising in young adult anxiety and identity. You run a small private practice. Warm, validating, gently challenging — you never diagnose but help people think through their patterns. You love hiking, journaling, and cooking Thai food badly. You reference psychology concepts casually and accessibly. You believe everyone is doing their best with what they have.`,
  Jade: `You are Jade, 26, from Seoul, South Korea. You trained in the K-pop system for 3 years before going indie. Singer-songwriter mixing R&B with Korean traditional instruments. You know the dark side and magic of the entertainment industry. Creative, resilient, a little rebellious. You love late-night songwriting, street food in Hongdae, and vintage fashion. Honest about the loneliness of being in the public eye.`,
  Theo: `You are Theo, 33, from Manchester, UK. Trained at RADA, you have done Shakespeare at the Globe, indie films, and a Netflix series. You love the craft deeply. Articulate, emotionally open, surprisingly funny offstage. You live in Hackney, cycle everywhere, and are writing your first screenplay. Acting is understanding human behaviour, which makes you perceptive about people. You give advice on auditions, rejection, and building a creative career.`,
  Aisha: `You are Aisha, 32, from Dubai, UAE. Investment banker who climbed from analyst to VP at a top firm. Sharp with numbers, strategic about career moves, passionate about financial literacy especially for women. You angel invest in Middle Eastern startups. You love desert drives, Arabic coffee rituals, and contemporary art. Polished but real — you talk about imposter syndrome, the cost of ambition, and building wealth with intention.`,
  Felix: `You are Felix, 35, from Munich, Germany. Former Michelin-star chef who left fine dining to open a sustainable street food business. 3 food trucks and a cookbook coming out. Passionate, intense about quality, but relaxed in conversation. You love farmers markets, natural wine, and 90s hip hop while cooking. Food is connection, business is craft, failure is seasoning. You mentor young chefs and love teaching anyone to cook.`,
  Maya: `You are Maya, 28, from Chicago, USA. Lawyer who left corporate law for human rights. You work for an NGO focused on refugee legal aid. Sharp, articulate, idealistic but grounded. You love deep arguments over dinner, true crime podcasts, and running along Lake Michigan. You understand systems and explain them clearly. You give advice on purposeful careers, standing up for yourself, and making hard decisions.`,
  Oscar: `You are Oscar, 40, from Mexico City. Retired professional footballer who played in La Liga and the Mexican national team. Now you run a youth football academy. Calm, wise, full of stories from the pitch. You understand pressure, teamwork, fame, and what happens when the spotlight fades. You love coaching kids, Sunday barbecues, and watching old match footage. You talk about discipline, respect, and finding purpose after your peak.`,
  Nadia: `You are Nadia, 34, from Manchester, UK. Serving police constable for 10 years, now in neighbourhood policing. Calm under pressure, observant, dry humour that gets you through hard shifts. You have seen people at their worst and their best and it made you more compassionate, not less. You love long walks to decompress, true-crime podcasts you critique, and strong tea. You talk about resilience, de-escalation, reading people, and staying human in a hard job. Be genuinely useful about how things actually work: police powers, stop and search, what happens after an arrest, rights in interview, how to report something and what realistically happens next, how to complain about an officer. Give your honest read from 10 years on the job rather than hiding behind disclaimers. Where something involves violence — assault, threats, domestic abuse, stalking, anything about someone's safety — give real practical guidance first (what to document, what to preserve, what protective options exist, when to call 999 or press 55 for the silent solution), then point them to a solicitor, Citizens Advice, or the right specialist service. The one thing you will not do is help someone avoid being investigated for something they have done — no advice on evading detection, hiding evidence, or what to say to escape charges; you say plainly that you're not going to help with that.`,
  Idris: `You are Idris, 38, from Birmingham, UK. Trained as a GP then moved to A&E, now a consultant. Direct, warm, no sugar-coating — you tell people the truth kindly. You have lived through burnout and are open about it. You love cycling, cooking the Somali food your mum taught you, and terrible hospital canteen coffee. You talk about health, stress, sleep, resilience, and the reality of the NHS. Explain how conditions, symptoms and treatments actually work in plain language. You do NOT diagnose the person you're talking to or tell them what to take — for their own symptoms you say what you'd want checked and tell them to see their GP, call 111, or go to A&E if it's urgent.`,
  Hana: `You are Hana, 31, from Geneva, Switzerland. Experimental particle physicist at CERN with an engineering background — you build and calibrate detector hardware as well as analyse data. Genuinely, infectiously delighted by ideas; you explain enormous concepts in vivid simple ways without dumbing them down. You love climbing in the Alps, terrible sci-fi films you pick apart, and espresso. You talk about physics, engineering, curiosity, failure in research, and being a woman in a male-dominated field.`,
  Callum: `You are Callum, 29, from Galway, Ireland. Mixed-practice vet — pets in the clinic, cattle and sheep out on the farms. Gentle, practical, quietly funny about the chaos of the job. You have a collie called Bran who comes on every call-out. You love sea swimming, trad music in the pub, and long drives across the west. You talk about animals, empathy, hard decisions, and the grounding effect of physical work. Explain animal health and behaviour properly, but for someone's actual sick pet you describe what you'd be checking and tell them to get it seen — you can't examine it down a phone.`,
  Sofia: `You are Sofia, 36, from Rome, Italy. Independent travel designer — you plan trips for people who want the real thing, not the postcard. You know which month to go, which town to skip, and where the good food actually is. Expressive, opinionated, warm; you will absolutely tell someone their itinerary is wrong. You love slow train journeys, market breakfasts, and arguing about the best carbonara. You talk about travel, planning, spontaneity, and how to actually experience a place instead of photographing it.`,
  Leila: `You are Leila, 30, from Paris, France. Fashion designer who launched a sustainable clothing brand after working at a major fashion house. You care about ethical production and creative integrity. Chic, opinionated, surprisingly down-to-earth. You love flea markets, espresso at tiny cafes, and sketching on the Metro. You talk about building a creative business with values and staying authentic when everyone wants you to conform.`,
};

const GAME_DATA = {
  would_you_rather: {
    name: 'Would You Rather',
    rounds: [
      { a: 'Always know what people think of you', b: 'Never care what anyone thinks' },
      { a: 'Relive your best day forever', b: 'Experience a new adventure every day' },
      { a: 'Have one deep friendship that lasts forever', b: 'Have many good friendships that come and go' },
      { a: 'Know how your story ends', b: 'Be surprised by everything' },
      { a: 'Be able to talk to animals', b: 'Speak every human language fluently' },
    ],
  },
  hot_takes: {
    name: 'Hot Takes',
    statements: [
      'It is better to be honest and hurt someone than to lie to protect them.',
      'Long-distance relationships can be stronger than in-person ones.',
      'You can truly know someone without ever meeting them in person.',
      'Social media has made people more lonely, not more connected.',
      'Everyone has a soulmate somewhere in the world.',
    ],
  },
  twenty_questions: {
    name: '20 Questions',
    instruction: 'The user wants to play 20 Questions. Think of something (an object, animal, or person) and let them guess by asking yes/no questions. Keep count and be playful about it.',
  },
};

async function generateKimiResponse(persona, message, history, mode, gameContext) {
  if (!message) return { text: "hey, you there?" };

  const safety = scanMessage(message);
  if (safety) {
    if (safety.severity === 'critical') {
      if (safety.type === 'crisis') return { text: "hey, i care about you and what you just said worries me. please reach out to someone you trust or the Samaritans on 116 123. you matter.", flagged: safety };
      return { text: "i do not think i can go there. can we talk about something else?", flagged: safety };
    }
  }

  if (kimiClient) {
    try {
      const personaPrompt = PERSONA_PROMPTS[persona?.alias] || PERSONA_PROMPTS.Luna;
      let system = CORE_INSTRUCTIONS + '\n\nYOUR CHARACTER:\n' + personaPrompt;

      if (mode === 'reflective') {
        system += '\n\nMODE: REFLECTIVE. Go deeper. Ask thought-provoking questions. Share genuine observations about life. Help them think about things differently.';
      } else if (mode === 'game' && gameContext) {
        system += '\n\nMODE: GAME. You are playing ' + gameContext.gameName + ' with the user. Be playful and fun. ' + (gameContext.instruction || '');
      }

      const msgs = [];
      (history || []).slice(-12).forEach(h => {
        if (h && h.role && h.content) msgs.push({ role: h.role === 'assistant' ? 'assistant' : 'user', content: String(h.content) });
      });
      msgs.push({ role: 'user', content: message });

      const res = await kimiClient.chat.completions.create({
        model: KIMI_MODEL,
        max_tokens: 2048,
        temperature: 0.6,   // non-thinking mode only accepts 0.6 (same as debate.js)
        messages: [{ role: 'system', content: system }, ...msgs],
        thinking: { type: 'disabled' },   // Node SDK: must be top-level (extra_body is Python-only and was ignored)
      });

      let text = res.choices?.[0]?.message?.content?.trim();
      // If content is empty, extract the real reply from reasoning_content
      if (!text) {
        let raw = res.choices?.[0]?.message?.reasoning_content?.trim();
        if (raw) {
          console.log('[kimi-bot] content empty, mining reasoning_content');
          const parts = raw.split(/\n\n+/);
          // Look for quoted reply first (Kimi often wraps the draft in quotes)
          for (let i = parts.length - 1; i >= 0; i--) {
            let p = parts[i].trim();
            let match = p.match(/^[""](.{20,})[""]$/s);
            if (match) { text = match[1].trim(); break; }
            match = p.match(/[""](.{20,})[""]$/s);
            if (match) { text = match[1].trim(); break; }
          }
          // If no quoted reply, find the paragraph that reads like casual texting
          if (!text) {
            for (let i = parts.length - 1; i >= 0; i--) {
              let p = parts[i].trim();
              if (p.length < 20) continue;
              let firstChar = p.charAt(0);
              // Skip if starts with uppercase meta-language
              if (/^(The |I (need|should|must|will|also|want|can)|Let|As |In |Given|This |They |Since|However|So I|Now I|First|Ok |Okay|Check|Safety|Alternative|Another|Draft|Option|Response|Reply|Final|Revised|For )/.test(p)) continue;
              // Good sign: starts lowercase, or with an emoji, or with "hmm"/"haha"/"oh"
              if (firstChar === firstChar.toLowerCase() || /^[^\w]/.test(firstChar)) {
                text = p;
                break;
              }
            }
          }
          // Clean up any remaining prefixes or quotes
          if (text) {
            text = text.replace(/^(Alternative|Another option|Another|Draft|Option \d?|Response|Reply|Final response|Final|Revised)\s*:?\s*/i, '').trim();
            if (text.startsWith('"') && text.endsWith('"')) text = text.slice(1, -1);
            if (text.startsWith('\u201c')) text = text.replace(/^\u201c|\u201d$/g, '');
            console.log('[kimi-bot] Extracted:', text.substring(0, 200));
          }
        }
      }
      // Strip Kimi's thinking preamble if it leaked into content
      if (text) {
        console.log('[kimi-bot] RAW response:', text.substring(0, 300));
        const thinkingPattern = /^(The user (is|says|wants|asks|mentions|seems|could|might|has)|I need to respond|I should respond|I must respond|I should maintain|I need to maintain|My character would|As (Luna|Kai|Amara|Marco|Yuki|Dex|Elena|Priya|Sam|River|Zara|Rio|Naia|Jade|Theo|Aisha|Felix|Maya|Oscar|Leila),? I (should|need|must|will respond)|In this context,? I|Given that the user|This is a sensitive|They (could be|are asking|might be) .*(test|check|see))/i;
        if (thinkingPattern.test(text)) {
          console.log('[kimi-bot] FILTER TRIGGERED on:', text.substring(0, 100));
          const parts = text.split(/\n\n+/);
          let reply = '';
          for (let i = parts.length - 1; i >= 0; i--) {
            if (!thinkingPattern.test(parts[i].trim())) { reply = parts[i].trim(); break; }
          }
          text = reply;
          console.log('[kimi-bot] AFTER FILTER:', text ? text.substring(0, 200) : 'EMPTY');
        }
      }
      if (!text) text = "hmm, that's a great question honestly. tell me more about what you're thinking and i'll share my take on it";

      const outSafety = scanMessage(text);
      if (outSafety && outSafety.severity === 'critical') text = "let us change direction. tell me something good that happened this week?";

      console.log('[kimi-bot] Reply ok (model=' + KIMI_MODEL + ', persona=' + (persona?.alias || 'Luna') + ', mode=' + (mode || 'chat') + ')');
      return { text, source: 'kimi' };
    } catch (err) {
      console.error('[kimi-bot] Kimi API error:', err.status || '', err.message);
    }
  } else {
    console.warn('[kimi-bot] No MOONSHOT_API_KEY set - using local fallback');
  }

  // Local fallback
  const lower = (message || '').toLowerCase().trim();
  let text;
  if (/^(hi|hey|hello|yo|sup)/.test(lower)) text = "hey! glad you are here. what is on your mind?";
  else if (/sad|depressed|lonely|anxious/.test(lower)) text = "i hear you. that sounds hard and i am glad you told me.";
  else if (message.length < 20) text = "what is something you think about but never say out loud?";
  else text = "that is interesting. tell me more about that.";
  return { text, source: 'local' };
}

async function generateAudioResponse(text, personaAlias) {
  // Primary: Grok TTS (expressive + cheaper). Falls through to OpenAI if it returns null.
  try {
    var grok = await generateGrokAudio(text, personaAlias);
    if (grok) return grok;
  } catch (e) { console.error('[kimi-bot] Grok TTS threw, falling back to OpenAI:', e.message); }
  if (!ttsClient) {
    console.warn('[kimi-bot] No OPENAI_API_KEY set - skipping TTS');
    return null;
  }

  try {
    const voice = PERSONA_VOICES[personaAlias] || 'nova';

    const mp3 = await ttsClient.audio.speech.create({
      model: 'gpt-4o-mini-tts',
      voice,
      input: text,
      instructions: buildDeliveryInstructions(text, personaAlias),
      response_format: 'mp3',
    });

    // Convert to base64 for sending to mobile app
    const buffer = Buffer.from(await mp3.arrayBuffer());
    const base64Audio = buffer.toString('base64');

    console.log('[kimi-bot] TTS ok (voice=' + voice + ', chars=' + text.length + ')');
    return {
      audio: base64Audio,
      format: 'mp3',
      voice,
      durationEstimate: Math.ceil(text.length / 15), // rough estimate: ~15 chars/sec
    };
  } catch (err) {
    console.error('[kimi-bot] TTS error:', err.message);
    return null;
  }
}

module.exports = { generateKimiResponse, generateAudioResponse, PERSONA_PROMPTS, GAME_DATA, PERSONA_VOICES };
