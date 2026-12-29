import { useStore } from '../lib/store'
import type { CarouselProps } from './carousel-parts'
import CoverFlow from './CoverFlow'
import EinkShelf from './EinkShelf'

/** 单本一排：普通屏幕是 3D 封面流；墨水屏一次只显示一本，不滚动、没有动画 */
export default function ShelfCarousel(props: CarouselProps) {
  const eink = useStore(s => !!s.settings.eink?.on)
  return eink ? <EinkShelf {...props} /> : <CoverFlow {...props} />
}
