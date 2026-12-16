/**
 * Kinds of answer a chat can give besides a reply we can read, in one list.
 *
 * Readable ones need no entry: plain text, a code window (lib/dom.ts) and a choice between
 * two replies (lib/driver.ts). A kind nobody listed stays an ordinary failure, and the page
 * snapshot taken with it is how it gets added here.
 */
import { deepQueryAll, isVisible, readText } from './dom';
import type { DriveFailure } from './types';

export interface ReplyKind {
  failure: DriveFailure;
  /** Said to the person, so it names what to do. */
  detail: string;
}

interface NoticeKind extends ReplyKind {
  says: RegExp;
}

const NOTICES: NoticeKind[] = [
  {
    failure: 'rate-limited',
    detail: 'Сайт сообщает, что лимит сообщений исчерпан. Подождите или уберите эту модель.',
    says: /(rate|message|usage) limit|limit reached|reached (your|the) .{0,20}limit|too many requests|лимит|слишком много запросов/i,
  },
  {
    failure: 'site-busy',
    detail: 'Сайт занят или отвечает ошибкой. Подождите минуту и нажмите «Send it again».',
    says: /server (is )?busy|at capacity|something went wrong|try again later|сервер занят|что-то пошло не так|попробуйте (ещё раз )?позже/i,
  },
];

const CAPTCHA: ReplyKind = {
  failure: 'captcha',
  detail: 'Сайт просит пройти проверку «я не робот». Пройдите её во вкладке сами.',
};

export const PICTURE: ReplyKind = {
  failure: 'picture-only',
  detail: 'Модель ответила картинкой, текста в ней для расширения нет.',
};

export const ASK_FOR_TEXT =
  'Your last answer came as a picture, which cannot be read. ' +
  'Repeat the same answer as plain text, with no images.';

/** Longer than this and it is a reply that mentions a limit, not a notice about one. */
const NOTICE_MAX_CHARS = 300;

const NOTICE_PLACES =
  '[role="alert"], [role="alertdialog"], [role="dialog"], [class*="toast" i], [class*="notification" i]';

function matchNotice(text: string): ReplyKind | undefined {
  const t = text.trim();
  if (!t || t.length > NOTICE_MAX_CHARS) return undefined;
  return NOTICES.find((n) => n.says.test(t));
}

/** A puzzle large enough to be solved; the small "protected by" badge is not one. */
function captchaShown(): boolean {
  return deepQueryAll('iframe[src*="captcha" i], iframe[src*="challenges.cloudflare" i], [class*="captcha" i]').some(
    (el) => {
      const box = el.getBoundingClientRect();
      return isVisible(el) && box.width > 200 && box.height > 100;
    },
  );
}

/**
 * Why a turn that already failed did so. Only ever asked about a failure, so a chat that
 * merely talks about limits cannot stop a panel.
 *
 * `reply` is what was read as the answer, for sites that put the notice where replies go.
 */
export function explainFailure(reply?: string): ReplyKind | undefined {
  if (captchaShown()) return CAPTCHA;
  if (reply) {
    const inReply = matchNotice(reply);
    if (inReply) return inReply;
  }
  for (const el of deepQueryAll(NOTICE_PLACES)) {
    if (!isVisible(el)) continue;
    const found = matchNotice(readText(el as HTMLElement));
    if (found) return found;
  }
  return undefined;
}

export function holdsPicture(turn: Element): boolean {
  return Array.from(turn.querySelectorAll('img, canvas')).some((el) => {
    const box = el.getBoundingClientRect();
    return box.width >= 200 && box.height >= 100;
  });
}
