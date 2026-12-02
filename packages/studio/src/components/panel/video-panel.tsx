/**
 * VideoPanel Component
 * 
 * A panel for managing video elements in the studio. Provides functionality
 * for searching, uploading, previewing, and adding video files to the timeline.
 * Features a grid layout with video thumbnails and hover actions.
 * 
 * @component
 * @param {Object} props
 * @param {MediaItem[]} props.items - List of video items to display
 * @param {string} props.searchQuery - Current search query
 * @param {(query: string) => void} props.setSearchQuery - Handle search query changes
 * @param {(item: MediaItem) => void} props.handleSelection - Handle video item selection
 * @param {(data: { file: File; blobUrl: string }) => void} props.handleFileUpload - Handle file uploads
 * 
 * @example
 * ```tsx
 * <VideoPanel
 *   items={videoItems}
 *   searchQuery=""
 *   setSearchQuery={setSearchQuery}
 *   handleSelection={handleSelect}
 *   handleFileUpload={handleUpload}
 * />
 * ```
 */

import { Wand2, Plus, Play, Pause } from "lucide-react";
import type { MediaItem } from "@twick/video-editor";
import { setTimelineDropMedia } from "@twick/video-editor";
import type { VideoPanelProps } from "../../types/media-panel";
import { useVideoPreview } from "../../hooks/use-video-preview";
import UrlInput from "../shared/url-input";


export function VideoPanel({
  items,
  onItemSelect,
  onUrlAdd,
  showAddByUrl = true,
  isLoading,
  dragNeedsProxy,
  proxyingId,
  canLoadMore,
  onLoadMore,
}: VideoPanelProps) {
  const { playingVideo, togglePlayPause } = useVideoPreview();
  return (
    <div className="panel-container">
      <div className="panel-title">Video Library</div>
     
     {/* Add by URL */}
      {showAddByUrl && (
        <div className="flex panel-section">
          <UrlInput type="video" onSubmit={onUrlAdd} />
        </div>
      )}

      {/* Media Grid */}
      <div className="media-content">
        <div className="media-grid">
          {(items || []).map((item: MediaItem) => (
            <div
              key={item.id}
              draggable
              // Always ADD (forceAdd=true) — matches the "+" button and drag-drop. Without this,
              // double-clicking a media item while a clip is selected REPLACES that clip's source
              // (silent data loss). To swap a source, use an explicit replace affordance, not a click.
              onDoubleClick={() => onItemSelect(item, true)}
              onDragStart={(e) => {
                // The payload exactly as before, plus the tile's kind as a drag type the timeline
                // can read while dragging (a video over the video track can be inserted).
                setTimelineDropMedia(e.dataTransfer, {
                  type: "video",
                  url: item.url,
                  // Public items must proxy before entering the timeline (drop path resolves it).
                  needsProxy: !!dragNeedsProxy,
                  name: `pexels-${item.id}.mp4`,
                });
                e.dataTransfer.effectAllowed = "copy";
              }}
              className="media-item media-item-draggable"
            
              style={proxyingId === item.id ? { opacity: 0.55, pointerEvents: "none" } : undefined}
            >
              {proxyingId === item.id && (
                <div
                  style={{
                    position: "absolute", inset: 0, display: "flex", alignItems: "center",
                    justifyContent: "center", zIndex: 5, fontSize: 11, fontWeight: 600,
                    color: "#fff", background: "rgba(0,0,0,0.45)", borderRadius: 6,
                  }}
                >
                  Adding…
                </div>
              )}
              <video
                src={item.url}
                poster={item.thumbnail}
                className="media-item-content"
                ref={(el) => {
                  if (el) {
                    el.addEventListener('ended', () => {
                      el.currentTime = 0;
                    }, { once: true });
                  }
                }}
              />

              {/* Duration */}
              {/* <div className="media-duration">
                0:13
              </div> */}

              {/* Corner play/pause control */}
              <div className="media-actions media-actions-corner">
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    const videoEl =
                      e.currentTarget.parentElement?.parentElement?.querySelector("video");
                    if (videoEl) {
                      togglePlayPause(item, videoEl);
                    }
                  }}
                  className="media-action-btn"
                >
                  {playingVideo === item.id ? (
                    <Pause className="icon-sm" />
                  ) : (
                    <Play className="icon-sm" />
                  )}
                </button>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    onItemSelect(item, true);
                  }}
                  onDoubleClick={(e) => e.stopPropagation()}
                  className="media-action-btn"
                >
                  <Plus className="icon-sm" />
                </button>
              </div>
            </div>
          ))}
        </div>

        {/* Empty state */}
        {items.length === 0 && (
          <div className="empty-state">
            <div className="empty-state-content">
              <Wand2 className="empty-state-icon" />
              <p className="empty-state-text">No videos found</p>
            </div>
          </div>
        )}

        {onLoadMore && canLoadMore && (
          <div className="panel-section">
            <button
              type="button"
              className="btn-ghost w-full"
              onClick={onLoadMore}
              disabled={isLoading}
            >
              {isLoading ? "Loading..." : "Load more"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}