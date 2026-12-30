import * as React from "react";
import { ImageOff } from "lucide-react";
import { cn } from "@/lib/utils";

export interface ImageFrameProps {
  src?: string | null;
  alt: string;
  emptyText?: string;
  className?: string;
  imgClassName?: string;
  onClick?: () => void;
  onImageError?: () => void;
}

/**
 * 暗色画布看图容器：固定深海夜色背景（--image-bg），支持加载失败降级与键盘/点击放大交互。
 */
export function ImageFrame({
  src,
  alt,
  emptyText = "暂无图片",
  className,
  imgClassName,
  onClick,
  onImageError,
}: ImageFrameProps) {
  const [broken, setBroken] = React.useState(false);

  React.useEffect(() => {
    setBroken(false);
  }, [src]);

  const interactive = typeof onClick === "function";

  return (
    <div
      className={cn("image-frame", interactive && "image-frame--interactive", className)}
      role={interactive ? "button" : undefined}
      tabIndex={interactive ? 0 : undefined}
      onClick={interactive ? onClick : undefined}
      onKeyDown={
        interactive
          ? (event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onClick?.();
              }
            }
          : undefined
      }
    >
      {src && !broken ? (
        <img
          src={src}
          alt={alt}
          loading="lazy"
          className={cn("image-frame__img", imgClassName)}
          onError={() => {
            setBroken(true);
            onImageError?.();
          }}
        />
      ) : (
        <div className="image-frame__empty">
          <ImageOff className="size-7" aria-hidden="true" />
          <span>{src && broken ? "图片加载失败" : emptyText}</span>
        </div>
      )}
    </div>
  );
}
