/**
 * AudioPanel Component
 * 
 * A panel for managing audio elements in the studio. Provides functionality
 * for searching, uploading, previewing, and adding audio files to the timeline.
 * 
 * @component
 * @param {Object} props
 * @param {MediaItem[]} props.items - List of audio items to display
 * @param {string} props.searchQuery - Current search query
 * @param {string | null} props.playingAudio - ID of currently playing audio, if any
 * @param {(query: string) => void} props.onSearchChange - Handle search query changes
 * @param {(item: MediaItem) => void} props.onItemSelect - Handle audio item selection
 * @param {(item: MediaItem) => void} props.onPlayPause - Toggle audio preview playback
 * @param {(data: { file: File; blobUrl: string }) => void} props.onFileUpload - Handle file uploads
 * 
 * @example
 * ```tsx
 * <AudioPanel
 *   items={audioItems}
 *   searchQuery=""
 *   playingAudio={null}
 *   onSearchChange={setSearchQuery}
 *   onItemSelect={handleSelect}
 *   onPlayPause={togglePlayback}
 *   onFileUpload={handleUpload}
 * />
 * ```
 */

import { Wand2, Plus, Volume2, Play, Pause } from "lucide-react";
import { setTimelineDropMedia } from "@twick/video-editor";
import UrlInput from "../shared/url-input";
import type { AudioPanelProps } from "../../types/media-panel";
import { useAudioPreview } from "../../hooks/use-audio-preview";


export const AudioPanel = ({
  items,
  onItemSelect,
  onUrlAdd,
  isLoading,
  dragNeedsProxy,
  proxyingId,
  canLoadMore,
  onLoadMore,
}: AudioPanelProps) => {
  const { playingAudio, togglePlayPause } = useAudioPreview();
  return (
    <div className="panel-container">
      <div className="panel-title">Audio Library</div>

      {/* Add by URL */}
      <div className="panel-section">
        <UrlInput type="audio" onSubmit={onUrlAdd} />
      </div>

      {/* Audio List */}
      <div className="media-content">
        <div className="media-list">
          {(items || []).map((item) => (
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
                  type: "audio",
                  url: item.url,
                  // Public items must proxy before entering the timeline (drop path resolves it).
                  needsProxy: !!dragNeedsProxy,
                  name: `pexels-${item.id}.mp3`,
                });
                e.dataTransfer.effectAllowed = "copy";
              }}
              className="media-list-item media-item-draggable"
            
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
              {/* Audio Info */}
              <div className="media-list-content">
                {/* Play/Pause button */}
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    togglePlayPause(item);
                  }}
                  className="media-action-btn"
                >
                  {playingAudio === item.id ? (
                    <Pause className="icon-sm" />
                  ) : (
                    <Play className="icon-sm" />
                  )}
                </button>

                {/* Audio Icon */}
                <div className={`media-list-icon ${playingAudio === item.id ? 'active' : ''}`}>
                  <Volume2 className="icon-sm" />
                </div>

                {/* Audio Title */}
                <div className="media-list-title">
                  {item.metadata?.title || item.metadata?.name}
                </div>

                {/* Quick Add button */}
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
              <p className="empty-state-text">No audio files found</p>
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
};