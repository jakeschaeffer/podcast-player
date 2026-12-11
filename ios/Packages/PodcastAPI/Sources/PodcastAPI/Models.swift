import Foundation

// Models for the routes the app uses, matching server/openapi.json. Field names stay snake_case on the wire;
// APIClient's decoder converts them. Every time is integer milliseconds (Unix ms for dates, ms into the
// recording for positions), so they decode as Int and the app converts at the edge.

public typealias ULID = String

// MARK: - Shared

/// A server state the app shows but must not crash on when the server adds a value.
public protocol LenientEnum: RawRepresentable, Codable, Sendable where RawValue == String {
  static var unknown: Self { get }
}

extension LenientEnum {
  public init(from decoder: Decoder) throws {
    let raw = try decoder.singleValueContainer().decode(String.self)
    self = Self(rawValue: raw) ?? .unknown
  }
}

public enum JobState: String, LenientEnum {
  case none, queued, running, deferred, failed, ready, unknown
}

/// A JSON value kept as-is, for decision records the app stores but does not interpret.
public enum JSONValue: Codable, Sendable, Hashable {
  case null, bool(Bool), number(Double), string(String), array([JSONValue]), object([String: JSONValue])

  public init(from decoder: Decoder) throws {
    let c = try decoder.singleValueContainer()
    if c.decodeNil() { self = .null }
    else if let v = try? c.decode(Bool.self) { self = .bool(v) }
    else if let v = try? c.decode(Double.self) { self = .number(v) }
    else if let v = try? c.decode(String.self) { self = .string(v) }
    else if let v = try? c.decode([JSONValue].self) { self = .array(v) }
    else { self = .object(try c.decode([String: JSONValue].self)) }
  }

  public func encode(to encoder: Encoder) throws {
    var c = encoder.singleValueContainer()
    switch self {
    case .null: try c.encodeNil()
    case .bool(let v): try c.encode(v)
    case .number(let v): try c.encode(v)
    case .string(let v): try c.encode(v)
    case .array(let v): try c.encode(v)
    case .object(let v): try c.encode(v)
    }
  }
}

/// A page of a list route; `next` is the cursor for `after`, nil on the last page.
public struct Page<Item: Codable & Sendable>: Codable, Sendable {
  public let items: [Item]
  public let next: String?
}

// MARK: - Devices

public struct Device: Codable, Sendable, Identifiable {
  public let id: ULID
  public let name: String
  public let platform: String
  public let createdAt: Int
  public let lastSeenAt: Int?
  public let revokedAt: Int?
}

public struct DeviceLogin: Codable, Sendable {
  public let device: Device
  /// Returned once; the app keeps it in the Keychain.
  public let token: String
}

// MARK: - Feeds

public struct Feed: Codable, Sendable, Identifiable, Hashable {
  public let id: ULID
  /// "podcast"; "text" for a publisher-text feed attached to a podcast (`textForFeedId`); "youtube" for a channel,
  /// whose episodes are videos; or "links" for the Pasted links show, the one-off files the owner pasted (followed,
  /// never refreshed, nothing to subscribe to). Library lists podcasts, channels and that show.
  public let kind: String
  public let textForFeedId: ULID?
  public let title: String?
  public let author: String?
  public let imageUrl: String?
  public let siteUrl: String?
  public let isPrivate: Bool
  public let autoProcess: Bool
  public let lastRefreshAt: Int?
  public let lastError: String?
  public let episodeCount: Int
  public let createdAt: Int
  /// In the library. A show opened from search without following it is false: manual, and out of Library and
  /// Today's new episodes. Optional so a server from before the field decodes (every feed was followed then).
  public let followed: Bool?
  /// A channel's older videos (`moreVideos`). Optional so a server from before the field decodes.
  public let moreVideos: MoreVideos?
}

/// Whether a channel's next videos can be asked for: idle, requested (the home fetcher is on it), failed (see
/// `error`), or ended (it reached the channel's first video).
public struct MoreVideos: Codable, Sendable, Hashable {
  public let status: String
  public let error: String?
}

/// `GET /v1/search/shows`: shows from the public directory (Apple Podcasts, or Podcast Index when configured).
public struct ShowSearch: Codable, Sendable {
  public struct Result: Codable, Sendable, Hashable, Identifiable {
    public let title: String
    public let author: String?
    public let feedUrl: String
    public let artworkUrl: String?
    public let siteUrl: String?
    public let episodeCount: Int?
    public let genres: [String]
    public let source: String
    /// Set when the server already has this feed, followed or not.
    public let feedId: ULID?
    /// Whether that feed is in the library; nil when there is no feed (or the server predates the field).
    public let followed: Bool?

    public var id: String { feedUrl }
  }
  public let source: String
  public let results: [Result]
}

/// `POST /v1/feeds`. The server's defaults (automatic processing, the 2 newest episodes transcribed) bill, so the app
/// always says what it wants. `followed: false` opens a show without adding it to the library; the server keeps such
/// a show manual, and the manual fields are sent anyway for a server that predates `followed`.
public struct CreateFeed: Codable, Sendable, Hashable {
  public var url: String
  public var autoProcess: Bool
  public var backfill: Int
  public var followed: Bool

  public init(url: String, autoProcess: Bool = false, backfill: Int = 0, followed: Bool = true) {
    self.url = url
    self.autoProcess = autoProcess
    self.backfill = backfill
    self.followed = followed
  }
}

/// `PATCH /v1/feeds/{id}`, as far as the app uses it: following or unfollowing a show.
public struct UpdateFeed: Codable, Sendable, Hashable {
  public var followed: Bool?

  public init(followed: Bool? = nil) {
    self.followed = followed
  }
}

// MARK: - Episodes

public struct Processing: Codable, Sendable, Hashable {
  public let audio: JobState
  public let transcript: JobState
  public let text: JobState
  public let summary: JobState
}

public struct Resume: Codable, Sendable, Hashable {
  public let positionMs: Int
  public let speed: Double
  public let finished: Bool
  public let deviceName: String?
  public let updatedAt: Int

  public init(positionMs: Int, speed: Double, finished: Bool, deviceName: String?, updatedAt: Int) {
    self.positionMs = positionMs
    self.speed = speed
    self.finished = finished
    self.deviceName = deviceName
    self.updatedAt = updatedAt
  }
}

/// An episode as lists return it.
public struct Episode: Codable, Sendable, Identifiable, Hashable {
  public let id: ULID
  public let feedId: ULID
  public let showTitle: String?
  public let title: String
  public let publishedAt: Int?
  public let durationMs: Int?
  public let imageUrl: String?
  public let assetId: ULID?
  public let transcriptId: ULID?
  public let hasSummary: Bool
  public let processing: Processing
  public let resume: Resume?
  /// "audio", or "video" when the episode is a video (a channel's, or a feed's video enclosure); the YouTube video it
  /// is or links; and where its video stands (docs/video-plan.md).
  public let mediaKind: String
  public let youtubeId: String?
  public let video: VideoState
}

/// Where an episode's video stands: none (no video exists), available (one can be fetched with
/// `requestVideo`), requested (on its way), ready (the recording has a video file), or failed (see `error`).
public struct VideoState: Codable, Sendable, Hashable {
  public let status: String
  public let error: String?
  public var isReady: Bool { status == "ready" }
  public var canRequest: Bool { status == "available" || status == "failed" }
}

extension EpisodeDetail {
  /// The loaded recording as a list row, with the local player's progress rather than the last server report.
  public func listItemForPlayback(positionMs: Int, durationMs: Int, speed: Double, finished: Bool) -> Episode {
    Episode(
      id: id, feedId: feedId, showTitle: showTitle, title: title, publishedAt: publishedAt,
      durationMs: durationMs > 0 ? durationMs : self.durationMs, imageUrl: imageUrl,
      assetId: assetId, transcriptId: transcriptId, hasSummary: hasSummary, processing: processing,
      resume: Resume(positionMs: positionMs, speed: speed, finished: finished, deviceName: nil, updatedAt: resume?.updatedAt ?? 0),
      mediaKind: mediaKind, youtubeId: youtubeId, video: video
    )
  }

  /// A channel's video that is not here yet: it opens on its details, and only asking for it starts the download.
  public var isUnfetchedChannelVideo: Bool { asset == nil && mediaKind == "video" && youtubeId != nil }
}

/// `GET /v1/queue`.
public struct QueuePage: Codable, Sendable {
  public let items: [Episode]
}

/// The body of `PUT /v1/queue`.
public struct QueueOrder: Codable, Sendable {
  public var episodeIds: [ULID]
  public init(episodeIds: [ULID]) { self.episodeIds = episodeIds }
}

public struct Chapter: Codable, Sendable, Hashable {
  public let startMs: Int
  public let endMs: Int
  public let startWord: Int?
  public let endWord: Int?
  public let title: String
  public let description: String?
  public let kind: String?
}

public struct Chapters: Codable, Sendable, Hashable {
  public let source: String
  public let transcriptId: ULID?
  public let items: [Chapter]
}

public struct PublisherText: Codable, Sendable, Hashable {
  public struct Section: Codable, Sendable, Hashable {
    public let title: String
    public let startMs: Int?
    public let startWord: Int?
  }
  public let id: ULID
  public let source: String
  public let kind: String?
  public let wordCount: Int
  public let sections: [Section]
  /// Set once the text has been aligned to the audio and became a transcript.
  public let alignedTranscriptId: ULID?
}

public struct AudioAsset: Codable, Sendable, Hashable {
  public let id: ULID
  public let durationMs: Int
  public let mime: String
  public let bytes: Int
  /// Signed and expiring (the `e` query parameter is the expiry in Unix seconds); AVPlayer plays it with no headers.
  public let audioUrl: String
  /// The recording's video file on the same timeline, signed like `audioUrl`; nil for a recording without a picture.
  public let videoUrl: String?
  public let videoWidth: Int?
  public let videoHeight: Int?
  public let videoBytes: Int?
}

public struct Takeaway: Codable, Sendable, Hashable {
  public let text: String
  public let word: Int?
}

public struct EpisodeSummary: Codable, Sendable, Hashable {
  public let id: ULID
  public let preview: String?
  public let takeaways: [Takeaway]
  public let chapters: [Chapter]?
  public let model: String?
  public let promptVersion: String?
}

/// An ad break, in milliseconds on the episode's asset. The player offers "Skip ad" while one plays and seeks to a few
/// seconds before `endMs`; with the owner's "Auto-skip ads" on it seeks there by itself as playback reaches one
/// (PlayerKit's AdSkip).
public struct AdBreak: Codable, Sendable, Hashable {
  public let startMs: Int
  public let endMs: Int
  /// `high` when two signals agree (publisher gap, sponsor phrase, ad chapter), `medium` when one does.
  public let confidence: String
  public let sources: [String]
  public let cue: String?

  public init(startMs: Int, endMs: Int, confidence: String = "high", sources: [String] = [], cue: String? = nil) {
    self.startMs = startMs
    self.endMs = endMs
    self.confidence = confidence
    self.sources = sources
    self.cue = cue
  }
}

/// An episode as `GET /v1/episodes/{id}` returns it: the list fields plus what the player needs.
public struct EpisodeDetail: Codable, Sendable, Identifiable, Hashable {
  public let id: ULID
  public let feedId: ULID
  public let showTitle: String?
  public let title: String
  public let publishedAt: Int?
  public let durationMs: Int?
  public let imageUrl: String?
  public let assetId: ULID?
  public let transcriptId: ULID?
  public let hasSummary: Bool
  public let processing: Processing
  /// Settable so a saved copy of the episode can carry the phone's own latest position (PlayerEngine, offline).
  public var resume: Resume?
  /// "audio", or "video" when the episode is a video (a channel's, or a feed's video enclosure); the YouTube video it
  /// is or links; and where its video stands (docs/video-plan.md).
  public let mediaKind: String
  public let youtubeId: String?
  public let video: VideoState
  public let descriptionHtml: String?
  public let link: String?
  /// The publisher's own text for this episode (from a text feed or email), when there is one.
  public let text: PublisherText?
  public let chapters: Chapters?
  /// Nil until the server has fetched the recording (`POST /v1/episodes/{id}/audio`).
  public let asset: AudioAsset?
  public let summary: EpisodeSummary?
  public let snipCount: Int
  /// Empty until the server's detection has run; optional so an older server still decodes.
  public let adBreaks: [AdBreak]?
}

// MARK: - Transcripts

/// One word: the server sends `[start_ms, end_ms, text]`.
public struct Word: Codable, Sendable, Hashable {
  public let startMs: Int
  public let endMs: Int
  public let text: String

  public init(startMs: Int, endMs: Int, text: String) {
    self.startMs = startMs
    self.endMs = endMs
    self.text = text
  }

  public init(from decoder: Decoder) throws {
    var c = try decoder.unkeyedContainer()
    startMs = try c.decode(Int.self)
    endMs = try c.decode(Int.self)
    text = try c.decode(String.self)
  }

  public func encode(to encoder: Encoder) throws {
    var c = encoder.unkeyedContainer()
    try c.encode(startMs)
    try c.encode(endMs)
    try c.encode(text)
  }
}

public struct TranscriptSegment: Codable, Sendable, Hashable {
  public let s: Int
  public let e: Int
  public let spk: String?
  /// Global index of this segment's first word.
  public let w0: Int
  public let words: [Word]

  public init(s: Int, e: Int, spk: String?, w0: Int, words: [Word]) {
    self.s = s
    self.e = e
    self.spk = spk
    self.w0 = w0
    self.words = words
  }
}

/// One of a transcript's voices: the show's host, a guest, or anyone else, named only when the publisher says who.
public struct Speaker: Codable, Sendable, Hashable {
  public let label: String
  public let role: String
  public let name: String?

  public init(label: String, role: String, name: String?) {
    self.label = label
    self.role = role
    self.name = name
  }

  /// What a label is shown as, or nil for no heading. Speech recognition's labels ("S1") show as the name when known,
  /// else "Host" or "Guest", else "Speaker 2". Publisher text's labels are names already ("Ari Emanuel", "Host",
  /// initials) and show as the name identified for them, else as written; its "Quote" (a passage the text quotes) and
  /// unlabelled prose have no heading. The server's speakerDisplayName is the reference;
  /// contracts/golden/speakers/speaker_names_v1.json holds the cases.
  public static func displayName(_ label: String?, in speakers: [Speaker]?) -> String? {
    guard let label, !label.isEmpty, label != quoteLabel else { return nil }
    let who = speakers?.first { $0.label == label }
    if let name = who?.name { return name }
    guard isRecognizedLabel(label) else { return label }
    switch who?.role {
    case "host": return "Host"
    case "guest": return "Guest"
    default: return "Speaker \(label.dropFirst())"
    }
  }

  /// How publisher text marks a quoted passage.
  public static let quoteLabel = "Quote"

  /// Speech recognition's labels: "S" and a number.
  static func isRecognizedLabel(_ label: String) -> Bool {
    label.count > 1 && label.first == "S" && label.dropFirst().allSatisfy(\.isASCIIDigit)
  }

  /// One voice's run of a clip's words, under the heading shown for it (nil: none). `speaker` is the first label of
  /// the run, for telling voices apart.
  public struct Turn: Equatable, Sendable, Decodable {
    public let speaker: String?
    public let name: String?
    public var text: String

    public init(speaker: String?, name: String?, text: String) {
      self.speaker = speaker
      self.name = name
      self.text = text
    }
  }

  /// A clip's words by voice, for the snip page: runs that show under the same heading (or under none) join, and the
  /// turns are worth showing only when more than one heading results; otherwise nil, and the clip reads as one block.
  /// So an article's prose and the passages it quotes are one block, and an interview's turns carry names.
  public static func clipTurns(_ runs: [(speaker: String?, text: String)], in speakers: [Speaker]?) -> [Turn]? {
    var turns: [Turn] = []
    for run in runs {
      let name = displayName(run.speaker, in: speakers)
      if let last = turns.last, last.name == name {
        turns[turns.count - 1].text += " " + run.text
      } else {
        turns.append(Turn(speaker: run.speaker, name: name, text: run.text))
      }
    }
    return turns.count > 1 ? turns : nil
  }
}

private extension Character {
  var isASCIIDigit: Bool { ("0"..."9").contains(self) }
}

public struct SpeakersResponse: Codable, Sendable {
  public let speakers: [Speaker]?
}

public struct Transcript: Codable, Sendable {
  public let id: ULID?
  public let assetId: ULID?
  public let language: String?
  public let wordCount: Int
  public let segments: [TranscriptSegment]
}

// MARK: - Playback

public struct PlaybackReport: Codable, Sendable, Hashable {
  public var positionMs: Int
  public var speed: Double
  public var playing: Bool
  public var finished: Bool
  /// Per-device, increasing; the server drops a report older than one it already has.
  public var seq: Int
  /// When the phone observed this position (Unix ms), so a replay after a flight cannot overwrite newer progress.
  public var observedAt: Int

  public init(positionMs: Int, speed: Double, playing: Bool, finished: Bool, seq: Int, observedAt: Int) {
    self.positionMs = positionMs
    self.speed = speed
    self.playing = playing
    self.finished = finished
    self.seq = seq
    self.observedAt = observedAt
  }
}

public struct PlaybackAck: Codable, Sendable {
  public let accepted: Bool
  public let positionMs: Int
  public let speed: Double
  public let playing: Bool
  public let finished: Bool
  public let seq: Int
  public let updatedAt: Int
}

// MARK: - Snips

public enum SnipStatus: String, LenientEnum {
  case waiting, selecting, preparing, ready, failed, unknown

  /// Still on its way: the card keeps polling.
  public var isPending: Bool { self == .waiting || self == .selecting || self == .preparing }
}

public struct SnipRevision: Codable, Sendable, Identifiable, Hashable {
  public let id: ULID
  public let rev: Int
  public let method: String
  public let status: SnipStatus
  public let transcriptId: ULID?
  public let startMs: Int
  public let endMs: Int
  public let startWord: Int?
  public let endWord: Int?
  public let excerpt: String?
  public let title: String?
  /// Who wrote the title: "model", "fallback", "owner", or "map" (the episode map's passage title, a stand-in until the
  /// summary's arrives).
  public let titleSource: String?
  /// Since snip-summary v3, bullets, one per line; earlier summaries are prose.
  public let summary: String?
  /// Who wrote the summary: "model", or "owner" (the owner's own bullets, which the summary job never replaces and a
  /// boundary edit carries); nil while there is none, and from a server older than the field.
  public let summarySource: String?
  /// A line copied word for word from the excerpt, chosen by the summary; nil when there is none.
  public let quote: String?
  public let summaryStatus: String
  public let clipUrl: String?
  public let clipDurationMs: Int?
  public let error: String?
  public let selection: JSONValue?
  public let createdAt: Int
}

public struct Snip: Codable, Sendable, Identifiable, Hashable {
  public let id: ULID
  public let assetId: ULID
  public let episodeId: ULID
  public let episodeTitle: String
  public let showTitle: String?
  /// The episode's artwork, else its show's.
  public let imageUrl: String?
  /// "audio" or "video": which of the episode's recordings the snip was cut from. An episode's snips are one list in
  /// time order whichever recording each came from.
  public let mediaKind: String
  public let anchorMs: Int
  public let heardFromMs: Int
  public let shareUrl: String
  public let shareState: String
  public let note: String?
  public let createdAt: Int
  public let capturedAt: Int?
  public let revision: SnipRevision?

  /// Like the web's isPending: no revision yet counts as pending.
  public var isPending: Bool { revision?.status.isPending ?? true }
}

public struct CreateSnip: Codable, Sendable, Hashable {
  /// Makes a replayed tap return the same snip (HTTP 200) instead of a second one.
  public var clientRequestId: String
  public var assetId: ULID
  public var anchorMs: Int
  public var heardFromMs: Int
  public var capturedAt: Int
  /// What the owner changed while the tap waited on the phone; nil when nothing.
  public var owner: Owner?

  /// A title, a note, bullets and a span set before the server had the tap. The server still chooses its own span
  /// first, then puts these over it, so nothing typed offline is lost to what it chose. The span is both ends or neither.
  public struct Owner: Codable, Sendable, Hashable {
    public var startMs: Int?
    public var endMs: Int?
    public var title: String?
    public var note: String?
    /// The owner's own summary, one bullet a line; kept as the owner's, never replaced by the model's.
    public var summary: String?

    public init(startMs: Int? = nil, endMs: Int? = nil, title: String? = nil, note: String? = nil, summary: String? = nil) {
      (self.startMs, self.endMs, self.title, self.note, self.summary) = (startMs, endMs, title, note, summary)
    }

    public var isEmpty: Bool { startMs == nil && endMs == nil && title == nil && note == nil && summary == nil }
  }

  public init(clientRequestId: String, assetId: ULID, anchorMs: Int, heardFromMs: Int, capturedAt: Int) {
    self.clientRequestId = clientRequestId
    self.assetId = assetId
    self.anchorMs = anchorMs
    self.heardFromMs = heardFromMs
    self.capturedAt = capturedAt
  }
}

/// A field an edit sets or clears. An edit's field of this type that is nil is left out of the body (no change);
/// `.clear` is sent as JSON null.
public enum FieldEdit<Value: Codable & Sendable & Hashable>: Codable, Sendable, Hashable {
  case set(Value)
  case clear

  /// `.set` for a value, `.clear` for nil.
  public init(_ value: Value?) {
    self = value.map { .set($0) } ?? .clear
  }

  public var value: Value? {
    if case .set(let v) = self { return v }
    return nil
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.singleValueContainer()
    self = c.decodeNil() ? .clear : .set(try c.decode(Value.self))
  }

  public func encode(to encoder: Encoder) throws {
    var c = encoder.singleValueContainer()
    switch self {
    case .set(let v): try c.encode(v)
    case .clear: try c.encodeNil()
    }
  }
}

/// `PATCH /v1/snips/{id}`. Boundaries are sent only when they changed, so a title-only save stays on the same
/// revision; with them `ifRevision` is required, so a replayed edit is refused (409) rather than duplicated. Title, note
/// and summary apply in place at any step of the snip, waiting for a transcript included, so replaying one is harmless
/// and an edit of those alone may leave `ifRevision` out (nil): the step after it, which may move the snip to a new
/// revision, then can't turn it away.
public struct EditSnip: Codable, Sendable, Hashable {
  public var startMs: Int?
  public var endMs: Int?
  public var title: String?
  /// The note: `.set` (trimmed by the server; an empty one clears it) or `.clear`; nil leaves it.
  public var note: FieldEdit<String>?
  /// The owner's own bullets, one per line (at most 2000 characters): `.set`, or `.clear` to show the model's again;
  /// nil leaves the summary as it is.
  public var summary: FieldEdit<String>?
  public var ifRevision: ULID?
  /// With new In/Out points: write the title and summary again (true) or keep them (false). Left out, the server
  /// writes them again only when the length changes by more than 10 s. The owner's own title and bullets stay either way.
  public var regenerateSummary: Bool?

  public init(
    startMs: Int? = nil, endMs: Int? = nil, title: String? = nil, note: FieldEdit<String>? = nil, summary: FieldEdit<String>? = nil,
    ifRevision: ULID? = nil, regenerateSummary: Bool? = nil
  ) {
    self.startMs = startMs
    self.endMs = endMs
    self.title = title
    self.note = note
    self.summary = summary
    self.ifRevision = ifRevision
    self.regenerateSummary = regenerateSummary
  }

  /// Whether the edit changes anything at all.
  public var isEmpty: Bool { startMs == nil && endMs == nil && title == nil && note == nil && summary == nil }

  private enum CodingKeys: String, CodingKey { case startMs, endMs, title, note, summary, ifRevision, regenerateSummary }

  // Decoded by hand so a JSON null comes back as `.clear`, not as "left out" (what decodeIfPresent would make of it).
  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    startMs = try c.decodeIfPresent(Int.self, forKey: .startMs)
    endMs = try c.decodeIfPresent(Int.self, forKey: .endMs)
    title = try c.decodeIfPresent(String.self, forKey: .title)
    note = c.contains(.note) ? try c.decode(FieldEdit<String>.self, forKey: .note) : nil
    summary = c.contains(.summary) ? try c.decode(FieldEdit<String>.self, forKey: .summary) : nil
    ifRevision = try c.decodeIfPresent(ULID.self, forKey: .ifRevision)
    regenerateSummary = try c.decodeIfPresent(Bool.self, forKey: .regenerateSummary)
  }
}

// MARK: - Prompts and evals

/// An eval's pass rate: `rate` is passed / n, `margin` the half-width of its 95% interval.
public struct EvalScore: Codable, Sendable, Hashable {
  public let passed: Int
  public let n: Int
  public let rate: Double
  public let margin: Double
}

/// The eval that scores a prompt, e.g. `titles` for the snip summary.
public struct EvalRef: Codable, Sendable, Hashable {
  public let id: String
  public let label: String
}

/// Of the live snips a prompt version (or the fixed rules) wrote for, how many the owner then changed.
public struct EditRate: Codable, Sendable, Hashable {
  public let snips: Int
  public let edited: Int
}

/// `GET /v1/prompts`: one prompt with its versions (newest first) and the one production uses.
public struct Prompt: Codable, Sendable, Identifiable, Hashable {
  public struct Version: Codable, Sendable, Identifiable, Hashable {
    public let version: String
    public let createdAt: Int
    public let active: Bool
    /// The version's latest finished run.
    public let score: EvalScore?
    /// What the owner changed of what this version wrote in use; nil when it has written for no live snip.
    public let edits: EditRate?

    public var id: String { version }
  }
  public let name: String
  public let label: String
  public let active: String
  /// False when production never calls this prompt (the span picker is off, or there is no text model).
  public let inUse: Bool
  public let eval: EvalRef?
  /// What the owner's edit of this prompt's output is called ("titles rewritten", "spans moved"); nil when what it
  /// writes can't be edited.
  public let editsLabel: String?
  /// Snip start only: the spans the fixed rules chose, and how many the owner moved.
  public let rulesEdits: EditRate?
  public let versions: [Version]

  public var id: String { name }

  /// "5 of 21 titles rewritten", or nil when there is nothing to count.
  public func editsText(_ rate: EditRate?) -> String? {
    guard let rate, let editsLabel else { return nil }
    return "\(rate.edited) of \(rate.snips) \(editsLabel)"
  }

  /// The prompt's own line: its active version's count, or the fixed rules' when they do the work (Snip start
  /// while it is off).
  public var editsLine: String? {
    editsText(versions.first { $0.active }?.edits) ?? editsText(rulesEdits).map { "Fixed rules: \($0)" }
  }
}

public enum EvalRunStatus: String, LenientEnum {
  case queued, running, done, failed, unknown

  public var isPending: Bool { self == .queued || self == .running }
}

public struct EvalRun: Codable, Sendable, Identifiable, Hashable {
  public struct Progress: Codable, Sendable, Hashable {
    public let done: Int
    public let total: Int
  }
  public let id: String
  public let eval: String
  public let version: String?
  public let runAt: Int
  public let status: EvalRunStatus
  public let score: EvalScore?
  public let progress: Progress?
  public let error: String?
}

/// `GET /v1/prompts/{name}/versions/{version}`: the text, the version before it (for its changes), and its runs.
public struct PromptVersion: Codable, Sendable, Hashable {
  public struct Previous: Codable, Sendable, Hashable {
    public let version: String
    public let text: String
  }
  public let name: String
  public let label: String
  public let version: String
  public let text: String
  public let createdAt: Int
  public let active: Bool
  public let previous: Previous?
  public let eval: EvalRef?
  public let runs: [EvalRun]
}

/// `GET /v1/evals/{eval}/runs/{run}`: the run and every case, failures first.
public struct EvalRunDetail: Codable, Sendable {
  public struct Case: Codable, Sendable, Identifiable, Hashable {
    public let id: String
    public let pass: Bool
    public let score: Int?
    public let expected: String
    public let actual: String
    public let note: String?
  }
  public let run: EvalRun
  public let cases: [Case]
}

// MARK: - Snips by episode

/// An episode the owner has snipped from (`GET /v1/snips/episodes`): the Snips tab's row.
public struct SnipEpisode: Codable, Sendable, Hashable, Identifiable {
  public let episodeId: ULID
  public let episodeTitle: String
  public let feedId: ULID
  public let showTitle: String?
  /// The episode's artwork, else its show's.
  public let imageUrl: String?
  public let snipCount: Int
  /// When the newest of its snips was made.
  public let lastSnippedAt: Int
  public var id: ULID { episodeId }

  public init(episodeId: ULID, episodeTitle: String, feedId: ULID, showTitle: String?, imageUrl: String?, snipCount: Int, lastSnippedAt: Int) {
    self.episodeId = episodeId
    self.episodeTitle = episodeTitle
    self.feedId = feedId
    self.showTitle = showTitle
    self.imageUrl = imageUrl
    self.snipCount = snipCount
    self.lastSnippedAt = lastSnippedAt
  }
}

/// A show the owner has snipped from (`GET /v1/snips/shows`), for the Snips tab's filter.
public struct SnipShow: Codable, Sendable, Hashable, Identifiable {
  public let feedId: ULID
  public let title: String?
  public let imageUrl: String?
  public let episodeCount: Int
  public let snipCount: Int
  public let lastSnippedAt: Int
  public var id: ULID { feedId }
}

public struct SnipShowList: Codable, Sendable {
  public let items: [SnipShow]
}

// MARK: - Sharing and status

public struct EpisodeShare: Codable, Sendable {
  public let shareUrl: String?
  public let state: String
  public let snipCount: Int
  public let createdAt: Int?
}

public struct Health: Codable, Sendable {
  public let ok: Bool
}

/// How the last month's snips stand with the owner's Readwise (`GET /v1/readwise`), and every send that failed.
public struct ReadwiseSummary: Codable, Sendable, Equatable {
  /// Whether the server sends snips to Readwise at all; the counts are zero when not.
  public let enabled: Bool
  public let days: Int
  public let since: Int
  /// Ready snips made in the window, less those the owner deleted in Readwise.
  public let snips: Int
  /// Of those, how many have a highlight in Readwise now.
  public let sent: Int
  /// Of those, how many are still to be sent for the first time.
  public let waiting: Int
  public let deletedInReadwise: Int
  public let failed: [Failure]

  public struct Failure: Codable, Sendable, Equatable, Identifiable {
    public let snipId: ULID
    public let title: String
    public let episodeTitle: String
    /// The snip was deleted here and taking its highlight out of Readwise failed.
    public let snipDeleted: Bool
    public let error: String
    public let failedAt: Int
    public var id: ULID { snipId }
  }
}

/// A topic search (`/v1/topic-searches`): episodes about a topic in any show, found by Exa's podcast search on the
/// server. A search runs for about a minute; poll `topicSearch(_:)` while `status` is "running".
public struct TopicSearch: Codable, Sendable, Identifiable, Hashable {
  /// One episode the search found, matched to what the server has.
  public struct Result: Codable, Sendable, Hashable, Identifiable {
    public struct Show: Codable, Sendable, Hashable {
      public let title: String
      public let author: String?
      public let feedUrl: String
      public let artworkUrl: String?
    }
    public let podcast: String
    public let title: String
    public let published: String?
    public let url: String?
    public let speaker: String?
    public let quote: String?
    public let why: String?
    /// Where the topic comes up, by the search's own transcript: approximate against ours.
    public let startMs: Int?
    /// "episode": ours, in `episode`; "show": a show the server has (`feedId`) without this episode; "new_show": a
    /// directory show in `show`, opened unfollowed with `createFeed`; "video": a YouTube video (`url`) to add; "none".
    public let match: String
    public let episode: Episode?
    public let feedId: ULID?
    public let followed: Bool?
    public let show: Show?
    public let youtubeId: String?

    public var id: String { "\(podcast)\u{1F}\(title)" }
  }
  public let id: ULID
  public let query: String
  /// "running", "completed" or "failed" (see `error`).
  public let status: String
  public let error: String?
  public let results: [Result]
  public let costDollars: Double?
  public let createdAt: Int
  public let completedAt: Int?
}

/// `GET /v1/topic-searches`: whether the server has topic search (an Exa key) and the newest searches.
public struct TopicSearches: Codable, Sendable {
  public let enabled: Bool
  public let items: [TopicSearch]
}

public struct StartTopicSearch: Codable, Sendable, Hashable {
  public var query: String
  public var clientRequestId: String
  public init(query: String, clientRequestId: String) {
    self.query = query
    self.clientRequestId = clientRequestId
  }
}
