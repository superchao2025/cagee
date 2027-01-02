// 对话停在底部时一直跟着最新内容：图片晚到、下方输入区变高、窗口缩放都不让最后几行被挡住。
const NEAR = 80;
/** 用户在消息区里点过之后这么久内的高度变化算作展开或收起，不跟着滚。 */
const TOGGLE_MS = 400;

export interface Follower {
  /** 滚到底部并开始跟随。 */
  pin(): void;
  /** 内容更新后调用，跟随中就滚到底部。 */
  follow(): void;
}

export function followBottom(scroll: HTMLElement): Follower {
  let pinned = true;
  let top = 0;
  let toggledAt = -Infinity;
  const gap = () => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight;
  const toBottom = () => {
    // 页面隐藏时没有尺寸，等显示出来再滚。
    if (!scroll.clientHeight) return;
    scroll.scrollTop = scroll.scrollHeight;
    top = scroll.scrollTop;
  };
  /** 只认往上滚为离开；内容变高也会拉开距离，但位置不会变小。 */
  const track = () => {
    if (!scroll.clientHeight) return;
    const now = scroll.scrollTop;
    if (now < top) {
      if (gap() < 2) pinned = true;
      // 慢慢往上滚时攒够一点再算。
      else if (top - now < 2 && pinned) return;
      else pinned = false;
    } else if (now > top && gap() < NEAR) pinned = true;
    top = now;
  };
  const follow = () => {
    track();
    if (pinned) toBottom();
  };

  scroll.addEventListener("scroll", track, { passive: true });
  const touched = (event: Event) => {
    if (event instanceof KeyboardEvent && event.key !== "Enter" && event.key !== " ") return;
    toggledAt = performance.now();
  };
  scroll.addEventListener("click", touched, true);
  scroll.addEventListener("keydown", touched, true);

  let height = 0;
  const observer = new ResizeObserver(() => {
    if (!scroll.clientHeight) return;
    const grew = scroll.scrollHeight > height;
    height = scroll.scrollHeight;
    track();
    if (pinned && grew && performance.now() - toggledAt < TOGGLE_MS && gap() >= NEAR) pinned = false;
    else if (pinned) toBottom();
  });
  observer.observe(scroll);
  for (const child of scroll.children) observer.observe(child);

  return {
    pin: () => {
      pinned = true;
      toggledAt = -Infinity;
      toBottom();
    },
    follow,
  };
}
