import PlayerKit
import PodcastAPI
import SwiftUI

/// Continue listening (the episode loaded in the player) and new episodes across all feeds. The queue button in the bar
/// pushes Up Next (UpNextView), as a player's queue button does; it is the way to the queue with nothing playing.
struct TodayView: View {
  @Environment(AppModel.self) private var model
  @Environment(PlayerEngine.self) private var engine
  @Binding var showPlayer: Bool
  /// The Today tab's navigation; the account menu pushes Prompts onto it.
  @Binding var path: NavigationPath
  @AppStorage(TranscriptTextSize.key) private var transcriptTextSize = TranscriptTextSize.large
  @AppStorage(SidewaysPlayer.key) private var sideways = SidewaysPlayer.karaoke
  @AppStorage(MediaFilter.key) private var chosenFilter = MediaFilter.all
  /// A phone with no server has no videos, and so no filter to choose.
  private var mediaFilter: MediaFilter { model.hasServer ? chosenFilter : .all }
  /// Find a show, opened from the empty first screen of a phone with no server.
  @State private var finding = false
  /// Read by the player itself (PlayerEngine.skipsAdsAutomatically), so it holds with the app out of sight too.
  @AppStorage(AdSkip.automaticKey) private var skipsAds = false
  @State private var episodes: [Episode] = []
  @State private var error: String?
  @State private var loaded = false
  /// How the past month's snips stand with Readwise, for the account menu; nil until read, or when the server is older.
  @State private var readwise: ReadwiseSummary?

  // The feed cache still populates New episodes, but never supplies a substitute for the mini player's episode.
  private var current: EpisodeDetail? { engine.status == .ready ? engine.episode : nil }

  @Environment(\.horizontalSizeClass) private var horizontalSizeClass
  @Environment(\.verticalSizeClass) private var verticalSizeClass
  @State private var size = CGSize.zero
  @State private var verticalBar = false

  /// The iPhone Duo open and held wide: what is under way (Continue listening, the next few up) on the left page, new
  /// episodes on the right, so no row runs across the fold.
  private var spread: Bool { UnfoldedDisplay.isSpread(horizontal: horizontalSizeClass, vertical: verticalSizeClass, size: size) }

  private var newEpisodes: [Episode] {
    // The server lists an unfollowed show's episode only while it is in progress, for Continue listening.
    Array(episodes.filter { $0.id != current?.id && !model.unfollowedFeeds.contains($0.feedId) && mediaFilter.includes($0.mediaKind) }.prefix(15))
  }

  var body: some View {
    // One list on the phone; held wide the leading list keeps its place (and scroll) and the new episodes move right.
    HingeSplit(split: spread, gapFill: Color(.systemGroupedBackground), line: false) {
      List {
        if let error {
          Text(error).foregroundStyle(.secondary)
        }
        // With no connection, what is on the phone is what there is to play.
        if error != nil, !model.downloads.items.isEmpty {
          Section("On the phone") {
            ForEach(model.downloads.items.sorted { $0.createdAt > $1.createdAt }) { d in
              DownloadRow(download: d) {
                engine.open(d.episodeID)
                showPlayer = true
              }
            }
          }
        }
        if let current {
          Section("Continue listening") {
            ContinueListeningRow(episode: current) { showPlayer = true }
          }
        }
        if spread {
          upNextSection
        } else {
          newEpisodesSection
        }
      }
      .contentMargins(.trailing, spread ? 8 : 0, for: .scrollContent)
    } trailing: {
      List { newEpisodesSection }
        .contentMargins(.leading, 8, for: .scrollContent)
    }
    // On the closed Duo, the system overlays its bar rather than reserving the full rail for the cards.
    .padding(.trailing, verticalBar && !spread ? 76 : 0)
    .background(VerticalBar(present: $verticalBar))
    .onGeometryChange(for: CGSize.self) { $0.size } action: { size = $0 }
    .overlay { if !loaded && error == nil { ProgressView() } }
    .navigationTitle("Today")
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) {
        Button("Up Next", systemImage: "text.line.last.and.arrowtriangle.forward") { path.append(UpNextRoute()) }
      }
      ToolbarItem(placement: .topBarTrailing) {
        Menu {
          Text(model.onPhone ? "On this phone" : model.serverURL.host() ?? "")
          Button("Downloads", systemImage: "arrow.down.circle") { path.append(DownloadsRoute()) }
          if model.hasServer {
            Button("Prompts", systemImage: "text.quote") { path.append(PromptRoute.list) }
            readwiseItem
          }
          Divider()
          TranscriptTextSize.picker($transcriptTextSize).pickerStyle(.menu)
          SidewaysPlayer.picker($sideways).pickerStyle(.menu)
          Toggle(isOn: $skipsAds) {
            // In a menu, a Text after the Label is the item's subtitle.
            Label("Auto-skip ads", systemImage: "forward.end")
            Text("With a sound")
          }
          // On the phone there is no account to leave: this goes back to the first screen, and the library stays.
          Button(model.onPhone ? "Use a server" : "Sign out", systemImage: "rectangle.portrait.and.arrow.right", role: .destructive) { model.signOut() }
        } label: {
          Image(systemName: "person.crop.circle")
        }
      }
    }
    .promptDestinations()
    .navigationDestination(for: DownloadsRoute.self) { _ in DownloadsView(showPlayer: $showPlayer) }
    .navigationDestination(for: UpNextRoute.self) { _ in UpNextView(showPlayer: $showPlayer) }
    .navigationDestination(for: ReadwiseRoute.self) { _ in ReadwiseView(summary: readwise) }
    .navigationDestination(isPresented: $finding) { AddShowView(showPlayer: $showPlayer, query: "") }
    // Back from finding a show: its episodes are new here.
    .onChange(of: finding) { _, now in if !now { Task { await load() } } }
    .task { await load() }
    .refreshable { await load() }
  }

  private var newEpisodesSection: some View {
    Section("New episodes") {
      if model.hasServer { MediaFilter.picker($chosenFilter) }
      // A new phone has no shows: one button, to the only thing there is to do.
      if model.onPhone, loaded, episodes.isEmpty, error == nil {
        Button { finding = true } label: {
          Text("Find a show").font(.title2.weight(.bold)).frame(maxWidth: .infinity, minHeight: 64)
        }
        .buttonStyle(.borderedProminent)
        .buttonBorderShape(.capsule)
        .listRowBackground(Color.clear)
        // This list's rows run to the trailing edge; a button is held in from it as far as it is from the leading one.
        .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 16))
      }
      ForEach(newEpisodes) { ep in
        EpisodeRow(episode: ep) { open(ep) }
          .episodeActions(ep) { open(ep, playing: true) }
      }
    }
  }

  /// Held wide, the left page's second half: the next three up, and the way to the whole queue.
  @ViewBuilder private var upNextSection: some View {
    let next = model.queue.filter { $0.id != current?.id }.prefix(3)
    if !next.isEmpty {
      Section("Up Next") {
        ForEach(next) { ep in
          UpNextRow(episode: ep) { open(ep) }
        }
        Button("See all") { path.append(UpNextRoute()) }
          .font(.body.weight(.semibold))
      }
    } else if current == nil, error == nil, loaded {
      Text("Nothing in progress").font(.title3.weight(.semibold)).foregroundStyle(.secondary)
        .listRowBackground(Color.clear)
    }
  }

  /// One line in the account menu when the server sends snips to Readwise: how many went this past month, and, only
  /// when some failed, a way to see them and send them again.
  @ViewBuilder private var readwiseItem: some View {
    if let readwise, readwise.enabled {
      Section("Readwise · past month") {
        if readwise.failed.isEmpty {
          Text(readwise.sentLine)
        } else {
          Button {
            path.append(ReadwiseRoute())
          } label: {
            // In a menu, a Text after the Label is the item's subtitle.
            Label("\(readwise.failed.count) send\(readwise.failed.count == 1 ? "" : "s") failed", systemImage: "exclamationmark.triangle")
            Text(readwise.sentLine)
          }
        }
      }
    }
  }

  private func load() async {
    // What was read last time shows at once; the server's answer replaces it when it comes.
    if !loaded, episodes.isEmpty, let saved = model.api.savedEpisodes(limit: 30), !saved.isEmpty {
      episodes = saved
      loaded = true
    }
    do {
      // The shows (for artwork, and which are unfollowed) are asked for alongside the episodes, not before them.
      // Up next too, so the queue button opens on it at once and its first episodes download as the setting says.
      async let feeds = model.feeds()
      async let queue: Void = model.refreshQueue()
      async let readwiseSummary = try? model.api.readwise()
      episodes = try await model.api.episodes(limit: 30).items
      _ = try? await feeds
      await queue
      if let summary = await readwiseSummary { readwise = summary }
      error = nil
    } catch {
      self.error = error.localizedDescription
    }
    loaded = true
  }

  /// Opening an episode shows it in the player without starting it, unless asked to play (its row's Play action).
  private func open(_ ep: Episode, playing: Bool = false) {
    engine.open(ep.id, autoplay: playing)
    showPlayer = true
  }
}

extension View {
  /// A list episode's other actions, beside tapping it to open it: swipe right, or press and hold, to play it now, to
  /// add it to the top of Up next (to play next) or to its end, or to download it.
  func episodeActions(_ episode: Episode, play: @escaping () -> Void) -> some View {
    modifier(EpisodeActions(episode: episode, play: play))
  }
}

private struct EpisodeActions: ViewModifier {
  @Environment(AppModel.self) private var model
  let episode: Episode
  let play: () -> Void
  @State private var added = 0

  func body(content: Content) -> some View {
    content
      .swipeActions(edge: .leading) {
        Button("Up Next", systemImage: "text.line.first.and.arrowtriangle.forward") { add() }
          .tint(.accentColor)
        Button("End of Up Next", systemImage: "text.line.last.and.arrowtriangle.forward") { add(atEnd: true) }
          .tint(.indigo)
        Button("Download", systemImage: "arrow.down.circle") { model.downloadEpisode(episode.id) }
          .tint(.gray)
      }
      .contextMenu {
        Button("Play", systemImage: "play.fill", action: play)
        Button("Add to Up Next", systemImage: "text.line.first.and.arrowtriangle.forward") { add() }
        Button("Add to End of Up Next", systemImage: "text.line.last.and.arrowtriangle.forward") { add(atEnd: true) }
        Button("Download", systemImage: "arrow.down.circle") { model.downloadEpisode(episode.id) }
      }
      .sensoryFeedback(.success, trigger: added)
  }

  private func add(atEnd: Bool = false) {
    model.addToQueue(episode, atEnd: atEnd)
    added += 1
  }
}

private struct ContinueListeningRow: View {
  @Environment(PlayerEngine.self) private var engine
  let episode: EpisodeDetail
  let open: () -> Void

  var body: some View {
    let row = episode.listItemForPlayback(
      positionMs: engine.positionMs, durationMs: engine.durationMs, speed: engine.speed, finished: engine.finished
    )
    EpisodeRow(episode: row, action: open)
      .episodeActions(row) {
        engine.open(episode.id, autoplay: true)
        open()
      }
  }
}

struct EpisodeRow: View {
  @Environment(AppModel.self) private var model
  let episode: Episode
  /// Off on a show's own page, where the name would only repeat.
  var showsShow = true
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      HStack(spacing: 12) {
        Artwork(url: model.artwork(episodeImage: episode.imageUrl, feedID: episode.feedId), size: 52)
        VStack(alignment: .leading, spacing: 3) {
          if showsShow { Text(episode.showTitle ?? "").font(.caption).foregroundStyle(.secondary).lineLimit(1) }
          Text(episode.title).font(.body.weight(.medium)).lineLimit(3)
          Text(detail).font(.caption).foregroundStyle(.secondary)
        }
      }
    }
    .buttonStyle(.plain)
  }

  private var detail: String {
    var parts: [String] = []
    if let published = episode.publishedAt {
      parts.append(Date(timeIntervalSince1970: Double(published) / 1000).formatted(.relative(presentation: .named)))
    }
    if let resume = episode.resume, !resume.finished, resume.positionMs > 0, let total = episode.durationMs {
      parts.append("\(Format.clock(total - resume.positionMs)) left")
    } else if let total = episode.durationMs {
      parts.append(Format.clock(total))
    }
    if episode.mediaKind == "video" || episode.video.isReady { parts.append("Video") }
    if !model.downloads.downloads(episodeID: episode.id).isEmpty { parts.append("On the phone") }
    return parts.joined(separator: " · ")
  }
}

enum Format {
  /// 1:02:03 or 4:05.
  static func clock(_ ms: Int) -> String {
    let total = max(0, ms / 1000)
    let (h, m, s) = (total / 3600, total / 60 % 60, total % 60)
    return h > 0 ? String(format: "%d:%02d:%02d", h, m, s) : String(format: "%d:%02d", m, s)
  }

  /// A short length in words: "55 sec", "2 min 5 sec", "3 min".
  static func duration(_ ms: Int) -> String {
    let total = max(0, Int((Double(ms) / 1000).rounded()))
    let (m, s) = (total / 60, total % 60)
    if m == 0 { return "\(s) sec" }
    return s == 0 ? "\(m) min" : "\(m) min \(s) sec"
  }
}
