/**
 * Marketing claim checker. Generated (or edited) copy may only promote features that are live.
 * Each issue blocks approval until the text is edited. This is a safety net, not a substitute for human review.
 */
export interface ProductFacts {
  live: { slug: string; name: string; description: string; steps: string[] }[];
  planned: { slug: string; name: string }[];
}

export interface ClaimIssue { rule: string; match: string; message: string }

const GUARANTEE = /\b(guarantee[ds]?|100\s?%\s?(accept|success|approv)\w*|always accepted|never rejected|assured (selection|approval)|official (government )?(app|tool|partner)|government[- ]approved|approved by (the )?(government|ssc|upsc|ibps|nta))/i;
// JS \b only understands ASCII word characters, so Devanagari patterns must not use it.
const GUARANTEE_IN = /(गारंटी|ग्यारंटी|पक्का (सिलेक्शन|अप्रूवल|selection)|हमखास|खात्रीशीर (निवड|प्रवेश))/;
const SUPERLATIVE = /(#\s?1\b|\bnumber one\b|\bno\.?\s?1\b|\bbest (app|tool) in (india|the world)\b|\bworld'?s (best|fastest|first)\b|नंबर (1|वन)|सबसे (अच्छा|बेस्ट) ऐप)/i;
const USER_STATS = /\b\d[\d,.]*\s?(k|lakh|lac|crore|million|m)?\+?\s?(users|downloads|customers|installs|students|people (use|trust))\b/i;
const RATING = /\b[1-5](\.\d)?\s?(★|stars?|rating)\b|★{3,}/i;
const TESTIMONIAL = /(["“][^"”]{12,}["”]\s*[-–—]\s*[A-Zऀ-ॿ][\wऀ-ॿ.]+)|\b(says|said) (our )?(customer|user)\b|\btestimonial\b/i;
const FREE_FOREVER_APP = /\b(app|application) (is )?(completely |totally )?free forever\b/i;

/** Words whose presence implies a planned (not yet built) tool. Derived from planned tool names. */
function plannedPatterns(f: ProductFacts) {
  const liveText = f.live.map((t) => t.name.toLowerCase()).join(' | ');
  return f.planned
    .map((p) => p.name.toLowerCase())
    // A planned name that is a substring of a live name (rare) would cause false positives: skip it.
    .filter((n) => !liveText.includes(n))
    .map((n) => ({ name: n, re: new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '[\\s-]+')}\\b`, 'i') }));
}

const EXTRA_UNAVAILABLE: [RegExp, string][] = [
  [/\b(background remov\w*|remove (the )?background)\b/i, 'Background removal'],
  [/\b(ocr|image to text|extract text)\b/i, 'Image to text / OCR'],
  [/\b(compress (a |your )?pdf|pdf compress\w*|reduce pdf size)\b/i, 'PDF compression'],
  [/\b(pdf to word|word to pdf|excel to pdf|ppt to pdf|powerpoint to pdf)\b/i, 'Office conversion'],
  [/\b(resume|cv) (maker|builder|generator)\b/i, 'Resume maker'],
  [/\b(document )?scanner\b/i, 'Document scanner'],
  [/\b(ai[- ]?(enhance|upscal)\w*|enhance (your )?photo)\b/i, 'AI photo enhancement'],
];

export function checkClaims(text: string, facts: ProductFacts, opts: { appLive: boolean }): ClaimIssue[] {
  const issues: ClaimIssue[] = [];
  const hit = (rule: string, re: RegExp, message: string) => {
    const m = text.match(re);
    if (m) issues.push({ rule, match: m[0], message });
  };
  hit('guarantee', GUARANTEE, 'Do not promise acceptance or imply government affiliation.');
  hit('guarantee', GUARANTEE_IN, 'Do not promise acceptance or selection.');
  hit('superlative', SUPERLATIVE, 'Unverifiable ranking claim.');
  hit('user_stats', USER_STATS, 'User/download numbers must come from verified analytics, not copy.');
  hit('rating', RATING, 'Do not state ratings in marketing copy.');
  hit('testimonial', TESTIMONIAL, 'Testimonials must be real, permissioned and attributed; generated ones are not allowed.');
  hit('free_forever_app', FREE_FOREVER_APP, 'The app has paid plans; only the website tools are free.');
  for (const p of plannedPatterns(facts)) hit('unavailable_feature', p.re, `"${p.name}" is not available yet.`);
  for (const [re, name] of EXTRA_UNAVAILABLE) {
    if (!facts.live.some((t) => re.test(t.name))) hit('unavailable_feature', re, `${name} is not available yet.`);
  }
  if (!opts.appLive) hit('app_not_live', /\b(download (the |our )?(docfix )?app|install (the )?app|play store|app store|google play)\b|ऐप डाउनलोड|अ‍ॅप डाउनलोड/i, 'The app is not in the stores yet; point to the website instead.');
  // De-duplicate identical rule+match pairs.
  return issues.filter((x, i) => issues.findIndex((y) => y.rule === x.rule && y.match.toLowerCase() === x.match.toLowerCase()) === i);
}
