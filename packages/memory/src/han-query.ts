/**
 * Turns a Chinese (or mixed Chinese/Latin) question into search terms.
 *
 * Chinese has no spaces, so splitting on whitespace yields one sentence-long phrase that matches
 * nothing. Words come from the built-in `Intl.Segmenter`; question filler is dropped.
 */
export interface HanQueryTerm {
  text: string;
  /** Words carry full weight; trigrams spanning adjacent words only add a phrase bonus. */
  kind: "word" | "phrase";
}

const MAX_WORDS = 16;
const MAX_PHRASES = 16;
const HAN = /\p{Script=Han}/u;
const LATIN_OR_DIGIT = /[a-z0-9]/;

const segmenter = new Intl.Segmenter("zh", { granularity: "word" });

const STOPWORDS = new Set(
  (
    "的 了 吗 呢 吧 啊 呀 嘛 着 过 地 得 是 有 在 和 与 及 或 跟 把 被 给 对 从 到 向 就 都 也 还 又 再 才 很 太 更 最 不 没 " +
    "我 你 您 他 她 它 咱 谁 哪 啥 这 那 个 些 种 次 里 上 下 中 内 外 前 后 时 会 能 可 要 想 让 用 做 说 聊 看 找 问 去 来 人 群 " +
    "我的 你的 您的 他的 她的 它的 谁的 我们 你们 他们 她们 咱们 自己 大家 有人 别人 这个 那个 这些 那些 这里 那里 哪里 哪儿 哪个 哪些 哪家 哪天 哪位 " +
    "什么 怎么 怎样 怎么样 怎么办 如何 为什么 为何 多少 几个 几点 是否 有没有 没有 是不是 能不能 可不可以 可以 能够 应该 需要 " +
    "一下 一个 一些 一点 有些 有关 关于 相关 以及 还有 或者 但是 因为 所以 如果 然后 而且 就是 不是 已经 " +
    "最近 之前 以前 以后 之后 刚才 现在 时候 上次 上周 昨天 今天 " +
    "说过 聊过 看过 提到 提过 讨论 告诉 知道 帮我 请问 找到 比较 群里 群友"
  ).split(" "),
);

export function containsHan(text: string): boolean {
  return HAN.test(text);
}

export function extractHanQueryTerms(query: string): HanQueryTerm[] {
  const words = new Set<string>();
  const phrases = new Set<string>();
  let run: string[] = [];

  const flushRun = (): void => {
    const text = run.join("");
    let singles = "";
    // Out-of-vocabulary words come back as single characters ("显|卡"): rejoin neighbours.
    for (const segment of [...run, ""]) {
      if (segment.length === 1) {
        singles += segment;
        continue;
      }
      if (singles.length >= 2) {
        words.add(singles);
      }
      singles = "";
      if (segment) {
        words.add(segment);
      }
    }
    for (let i = 0; i + 3 <= text.length; i += 1) {
      phrases.add(text.slice(i, i + 3));
    }
    run = [];
  };

  for (const { segment, isWordLike } of segmenter.segment(query.toLowerCase())) {
    if (!isWordLike || STOPWORDS.has(segment)) {
      flushRun();
    } else if (HAN.test(segment)) {
      run.push(segment);
    } else {
      flushRun();
      if (segment.length >= 2) {
        words.add(segment);
      }
    }
  }
  flushRun();

  const keptWords = [...words].slice(0, MAX_WORDS);
  const keptPhrases = [...phrases].filter((p) => !words.has(p)).slice(0, MAX_PHRASES);
  return [
    ...keptWords.map((text): HanQueryTerm => ({ text, kind: "word" })),
    ...keptPhrases.map((text): HanQueryTerm => ({ text, kind: "phrase" })),
  ];
}

/** Substring match, except two-letter Latin terms ("ai") must not match inside words ("email"). */
export function containsTerm(lowerText: string, term: string): boolean {
  let at = lowerText.indexOf(term);
  if (term.length > 2 || HAN.test(term)) {
    return at >= 0;
  }
  while (at >= 0) {
    const before = lowerText[at - 1] ?? "";
    const after = lowerText[at + term.length] ?? "";
    if (!LATIN_OR_DIGIT.test(before) && !LATIN_OR_DIGIT.test(after)) {
      return true;
    }
    at = lowerText.indexOf(term, at + 1);
  }
  return false;
}
