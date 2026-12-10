import Foundation
import Observation
import OnDevice
import PlayerKit
import PodcastAPI
import SnipActivity
import SyncKit
import UIKit

/// Wires the client, the player engine and the outboxes together for one server, and owns sign-in state.
@MainActor @Observable
final class AppModel {
  /// The one model, made when the process starts (SnipApp.init), whether or not a screen ever shows.
  static let shared = AppModel()
  static let serverKey = "server.url"
  nonisolated static let unauthorized = Notification.Name("AppModel.unauthorized")

  /// The address that stands for "this phone": a build with no server keeps its shows, episodes, place and Up Next
  /// in a file on the phone, and `OnDevice.LocalBackend` answers the same API from it (docs/store-app-plan.md).
  /// Nothing is ever sent to it.
  static let phoneServer = URL(string: "http://this-phone.invalid")!

  private(set) var serverURL: URL
  /// Everything is kept on this phone; there is no server.
  var onPhone: Bool { serverURL == Self.phoneServer }
  /// What needs a server for now: snips, transcripts, summaries, topic search, video, Readwise, prompts. Their
  /// controls are hidden on a phone without one, each until the phone can do it itself.
  var hasServer: Bool { !onPhone }
  /// The backend on the phone, when there is no server.
  @ObservationIgnored private var local: LocalBackend?
  private(set) var signedIn: Bool
  private(set) var api: APIClient
  private(set) var engine: PlayerEngine
  /// Recordings kept on the phone, with their episodes' details and transcripts, for playing with no connection.
  private(set) var downloads: DownloadStore
  /// Show artwork by feed id, for episodes that have none of their own (Stratechery's don't).
  private(set) var showArtwork: [ULID: String] = [:]
  /// Shows opened from search without following them: their episodes stay out of Today's new episodes.
  private(set) var unfollowedFeeds: Set<ULID> = []
  private var tokens: TokenStore
  private var reporter: PlaybackReporter
  private var snips: SnipOutbox
  /// The card for the latest snip tap, shown in the player until closed.
  var snipCard: SnipCardModel?
  /// Taps kept on the phone because the server couldn't be reached, oldest first; each is sent when it can be.
  private(set) var waitingSnips: [SnipOutbox.Pending] = []
  /// A waiting tap being given a title, a note or another length (WaitingSnipSheet).
  var editingWaiting: SnipOutbox.Pending?
  /// A snip whose title the Live Activity asked to rename (`open(_:)`): the player opens on it.
  var renameRequest: ULID?
  /// A snip's page is showing its words sideways, full screen; the mini player hides meanwhile.
  var readingSideways = false
  /// The snip page pushed in the player (from its snip bar, or the Live Activity's title). Kept here rather than in the
  /// player's own state, which is made anew when the iPhone Duo is folded or opened (the player moves between a sheet
  /// and a full-screen cover), so the page is still there after it.
  var playerSnip: SnipRoute?
  /// The state of the snip pages made recently, by snip: a page built again (the player rebuilt, the device turned)
  /// takes its model back, with the field being typed in, its draft and the span being adjusted.
  @ObservationIgnored private var snipPages: [(id: ULID, model: SnipPageModel)] = []

  /// The model for a snip's page: the one a page of this snip had, else a new one.
  func snipPage(_ id: ULID) -> SnipPageModel {
    if let kept = snipPages.first(where: { $0.id == id })?.model { return kept }
    let made = SnipPageModel(snipID: id, api: api)
    // A few at most; one being typed in, or still on screen, is never dropped.
    snipPages.append((id, made))
    if snipPages.count > 6, let old = snipPages.firstIndex(where: { !$0.model.holdsWork && !$0.model.showing }) {
      snipPages.remove(at: old)
    }
    return made
  }

  /// Opens a snip's page in the player afresh (renaming, say), rather than as it was left.
  func openInPlayer(_ route: SnipRoute) {
    if let kept = snipPages.firstIndex(where: { $0.id == route.id }), !snipPages[kept].model.holdsWork {
      snipPages.remove(at: kept)
    }
    playerSnip = route
  }
  /// Up next in the owner's order, without the one playing (`refreshQueue`): ones heard partway and not yet placed
  /// first, last listened first, then the ones placed or added.
  private(set) var queue: [Episode] = []
  /// The episode just left for another, until the server's queue has caught up with its final report.
  private var justLeft: ULID?
  private let liveActivity = LiveActivityController()
  private let sounds = SnipSounds()

  /// The server this build names in Info.plist (`PodcastServerURL`, from Config/Signing.xcconfig and Local.xcconfig),
  /// if any: a shared build names none, and its login screen starts blank.
  static var defaultServer: URL? {
    guard let fromPlist = Bundle.main.object(forInfoDictionaryKey: "PodcastServerURL") as? String, !fromPlist.isEmpty else { return nil }
    return URL(string: fromPlist)
  }
  /// What the login screen offers: the server last signed in to on this phone, else the build's default.
  var suggestedServer: String? {
    let last = UserDefaults.standard.string(forKey: Self.serverKey)
    return (last == Self.phoneServer.absoluteString ? nil : last) ?? Self.defaultServer?.absoluteString
  }

  init() {
    let saved = UserDefaults.standard.string(forKey: Self.serverKey).flatMap(URL.init(string:))
    // With nothing to offer, the model still needs a client to hold; nothing is called before sign-in.
    var server = saved ?? Self.defaultServer ?? URL(string: "http://localhost:8080")!
    #if DEBUG
      // `-usePhone 1`: open on the library kept on this phone, past the first screen (scripted checks).
      if UserDefaults.standard.bool(forKey: "usePhone") {
        server = Self.phoneServer
        TokenStore(server: server).save("this-phone")
      }
      // `-firstScreen start|server` shows the first screen (LoginView), so nothing signs in for it.
      if UserDefaults.standard.string(forKey: "firstScreen") == nil, TokenStore(server: server).load() == nil, let dev = DevAuth.load() {
        server = dev.server
        TokenStore(server: server).save(dev.token)
      }
    #endif
    let parts = Self.connect(to: server)
    (serverURL, tokens, api, reporter, engine, snips, downloads, local) = (server, parts.tokens, parts.api, parts.reporter, parts.engine, parts.snips, parts.downloads, parts.local)
    signedIn = parts.tokens.load() != nil
    // The share sheet reads the server from the Keychain (SharedSession); a build from before it wrote nothing there.
    // It has no way to reach the phone's own library, so there it is told of none.
    if signedIn, server != Self.phoneServer { SharedSession.rememberServer(server) }
    listenForDeliveredSnips()
    wireQueue()
    wireLiveActivity()
    restoreSaved()
    watchPhoneJobs()
    Task { await refreshWaiting() }
    // Any 401 outside login means the device was revoked or the token is gone: back to the login screen.
    NotificationCenter.default.addObserver(forName: Self.unauthorized, object: nil, queue: .main) { [weak self] _ in
      MainActor.assumeIsolated { self?.signOut() }
    }
  }

  // MARK: Sign-in

  func signIn(server: URL, password: String) async throws {
    let login = try await APIClient(baseURL: server, token: { nil })
      .login(password: password, deviceName: UIDevice.current.name)
    adopt(server, token: login.token)
    SharedSession.rememberServer(server)
  }

  /// Start, or go back to, the library kept on this phone: no server, no account, nothing to sign in to.
  func usePhone() {
    // Nothing checks this token; it marks the phone as set up, as a server's token marks a sign-in.
    adopt(Self.phoneServer, token: "this-phone")
    SharedSession.forgetServer()
    Task { await refreshLibrary() }
  }

  /// The phone's own transcription runs in the background, queued by playing as much as by Transcribe. Until the
  /// episode playing has its transcript and plays its saved file, it is read again every few seconds: the transcript
  /// then shows wherever the player is, and playback moves to the file the transcript's times belong to (inserted
  /// ads make the stream a different recording). A server's episode is left alone; its screens poll for themselves.
  @ObservationIgnored private var phoneWatch: Task<Void, Never>?

  private func watchPhoneJobs() {
    phoneWatch?.cancel()
    guard onPhone else { return }
    phoneWatch = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(5))
        guard let self, self.onPhone else { return }
        await self.catchUpPlaying()
      }
    }
  }

  private func catchUpPlaying() async {
    guard let playing = engine.episode else { return }
    let before = playing.asset?.audioUrl
    let local = before?.hasPrefix("file:") ?? false
    guard playing.transcriptId == nil || !local else { return }
    await engine.refreshEpisode()
    if !local, let now = engine.episode?.asset?.audioUrl, now != before, now.hasPrefix("file:") { await engine.reload() }
  }

  /// On a phone with no server, nothing else fetches the shows' feeds: read the ones not read lately. The server
  /// does this itself on a timer.
  func refreshLibrary() async {
    await local?.refreshFeeds(olderThan: 15 * 60)
  }

  private func adopt(_ server: URL, token: String) {
    UserDefaults.standard.set(server.absoluteString, forKey: Self.serverKey)
    engine.pause()
    downloads.invalidate()
    let parts = Self.connect(to: server)
    parts.tokens.save(token)
    (serverURL, tokens, api, reporter, engine, snips, downloads, local) = (server, parts.tokens, parts.api, parts.reporter, parts.engine, parts.snips, parts.downloads, parts.local)
    snipPages = []
    playerSnip = nil
    listenForDeliveredSnips()
    wireQueue()
    wireLiveActivity()
    queue = []
    restoreSaved()
    watchPhoneJobs()
    signedIn = true
  }

  func signOut() {
    engine.pause()
    liveActivity.end()
    tokens.clear()
    api.saved?.clear()
    queue = []
    SharedSession.forgetServer()
    signedIn = false
  }

  /// What was last read from this server and kept on the phone: shown until the server answers, or instead of it
  /// with no connection.
  private func restoreSaved() {
    guard signedIn || tokens.load() != nil else { return }
    if let feeds = api.savedFeeds() { remember(feeds) }
    if let items = api.savedQueue() { queue = items }
  }

  private func remember(_ feeds: [Feed]) {
    showArtwork = Dictionary(feeds.compactMap { f in f.imageUrl.map { (f.id, $0) } }, uniquingKeysWith: { a, _ in a })
    unfollowedFeeds = Set(feeds.filter { $0.followed == false }.map(\.id))
  }

  /// Every feed, followed or not, remembering each show's artwork for `artwork(for:)` and which are unfollowed.
  func feeds() async throws -> [Feed] {
    let feeds = try await api.feeds()
    remember(feeds)
    return feeds
  }

  /// An episode's own artwork, else its show's, like the web app's `feedArtwork`.
  func artwork(episodeImage: String?, feedID: ULID) -> String? {
    episodeImage ?? showArtwork[feedID]
  }

  /// Retry waiting reports and snip taps; called when the app comes back to the foreground.
  func flushOutboxes() {
    let (reporter, snips) = (self.reporter, self.snips)
    Task {
      await reporter.flush()
      await snips.flush()
      await refreshWaiting()
    }
  }

  // MARK: Downloads

  /// How many of Up next's first episodes the phone keeps by itself: 0, 1 or 3.
  static let autoDownloadKey = "downloads.upNext"

  /// Download an episode's recording (its video when video is wanted and it has one). An episode without a recording
  /// yet is fetched on the server first, then downloaded once it is there.
  func downloadEpisode(_ id: ULID, automatic: Bool = false) {
    Task {
      guard var ep = try? await api.episode(id) else { return }
      if ep.asset == nil {
        guard let prepared = try? await api.prepareAudio(id) else { return }
        ep = prepared
        for _ in 0..<40 where ep.asset == nil {
          try? await Task.sleep(for: .seconds(3))
          guard let fresh = try? await api.episode(id) else { return }
          ep = fresh
        }
      }
      guard ep.asset != nil else { return }
      downloads.download(ep, video: engine.wantsVideo, automatic: automatic)
    }
  }

  /// Up next's first few episodes, as the setting says, are kept on the phone; called after Up next is read.
  private func autoDownload() {
    let count = UserDefaults.standard.integer(forKey: Self.autoDownloadKey)
    guard count > 0 else { return }
    for episode in queue.prefix(count) {
      guard let assetID = episode.assetId, downloads.localURL(assetID: assetID, preferVideo: engine.wantsVideo) == nil,
        downloads.state(assetID: assetID, video: true) == nil, downloads.state(assetID: assetID, video: false) == nil
      else { continue }
      downloadEpisode(episode.id, automatic: true)
    }
  }

  // MARK: Queue

  /// Re-read Up next. The episode just left goes first even if its last report hasn't reached the server yet.
  func refreshQueue() async {
    guard let items = try? await api.queue() else { return }
    apply(items)
  }

  private func apply(_ items: [Episode]) {
    var next = items.filter { $0.id != engine.episode?.id }
    if let left = justLeft, let i = next.firstIndex(where: { $0.id == left }) {
      next.insert(next.remove(at: i), at: 0)
    }
    queue = next
    autoDownload()
  }

  /// A drag in Up next: shown at once, then saved as the whole order. A failed save puts back the server's order.
  func moveQueue(from source: IndexSet, to destination: Int) {
    queue.move(fromOffsets: source, toOffset: destination)
    justLeft = nil
    let order = queue.map(\.id)
    Task {
      if let items = try? await api.reorderQueue(order) { apply(items) } else { await refreshQueue() }
    }
  }

  /// Add an episode to Up next: at the top, to play next, or at the end. At the top it is shown there at once, and
  /// the episode just left no longer goes above it.
  func addToQueue(_ episode: Episode, atEnd: Bool = false) {
    if !atEnd, episode.id != engine.episode?.id {
      queue.removeAll { $0.id == episode.id }
      queue.insert(episode, at: 0)
      justLeft = nil
    }
    Task {
      if let items = try? await api.addToQueue(episode.id, atEnd: atEnd) { apply(items) } else { await refreshQueue() }
    }
  }

  /// Take an episode out of Up next without marking it played; it comes back if it is played again.
  func removeFromQueue(_ episode: Episode) {
    queue.removeAll { $0.id == episode.id }
    if justLeft == episode.id { justLeft = nil }
    Task {
      if let items = try? await api.removeFromQueue(episode.id) { apply(items) } else { await refreshQueue() }
    }
  }

  /// Play the first episode up next, if any; called when one ends.
  ///
  /// The recording has stopped, so iOS may suspend the app at any moment: background time is asked for until the next
  /// episode is loaded and playing (or 30 s), and Up next as shown is used if the server can't be reached.
  func playNext(after finishedID: ULID? = nil) async {
    let background = UIApplication.shared.beginBackgroundTask(withName: "Up next")
    defer { UIApplication.shared.endBackgroundTask(background) }
    let shown = queue
    await refreshQueue()
    let candidates = queue.isEmpty ? shown : queue
    guard let next = candidates.first(where: { $0.id != finishedID }) else { return }
    engine.open(next.id, autoplay: true)
    for _ in 0..<120 {
      if engine.playing { return }
      if case .error = engine.status { return }
      try? await Task.sleep(for: .milliseconds(250))
    }
  }

  /// Take an episode out of Up next by marking it played (its position is kept).
  func markPlayed(_ episode: Episode) {
    queue.removeAll { $0.id == episode.id }
    guard let assetID = episode.assetId else { return }
    let resume = episode.resume
    Task {
      await reporter.report(
        assetID: assetID, positionMs: resume?.positionMs ?? 0, speed: resume?.speed ?? 1, playing: false, finished: true)
    }
  }

  private func wireQueue() {
    engine.onLeave = { [weak self] id, position, finished in
      guard let self, position > 0, !finished else { return }
      self.justLeft = id
      Task { await self.refreshQueue() }
    }
    engine.onFinished = { [weak self] id in
      guard let self else { return }
      if self.justLeft == id { self.justLeft = nil }
      Task { await self.playNext(after: id) }
    }
    // Headphones' next track (AirPods' double press, or a double tap set to Next Track) snips; see RemoteCommands.
    engine.onNextTrack = { [weak self] in
      guard let self else { return }
      Task { await self.snip() }
    }
  }

  // MARK: Live Activity

  /// The lock screen's and Dynamic Island's activity follows the player's reports, and its buttons act on the player.
  private func wireLiveActivity() {
    let report = engine.onReport
    engine.onReport = { [weak self] id, position, speed, playing, finished in
      report?(id, position, speed, playing, finished)
      guard let self else { return }
      self.liveActivity.update(self.engine)
    }
    PlaybackActivityControl.handler = { [weak self] action in
      guard let self else {
        LiveActivityController.log.notice("an activity button was pressed with no app model to take it")
        return
      }
      switch action {
      case .toggle: await self.togglePlayback()
      case .back: self.engine.skip(by: -15_000)
      case .forward: self.engine.skip(by: 30_000)
      case .snip: await self.snipFromActivity()
      case .skipAd: self.engine.skipAd()
      }
    }
    engine.onAdBreakChange = { [weak self] in
      guard let self else { return }
      self.liveActivity.update(self.engine)
    }
    // The owner's setting skipped an ad break: the jump is heard, so it's never a mystery where the episode went.
    engine.onAdSkipped = { [weak self] _ in
      self?.sounds.adSkipped()
      UIAccessibility.post(notification: .announcement, argument: "Skipped an ad")
    }
  }

  /// The activity's Play or pause. The intent waits for the audio to start: iOS may suspend the app once it returns.
  /// A relaunched app (iOS ended it while paused) has an empty player, so Play opens the activity's episode first.
  private func togglePlayback() async {
    switch engine.status {
    case .ready:
      await engine.toggle()?.value
    case .idle, .error:
      guard let id = liveActivity.episodeID else { return }
      await engine.open(id, autoplay: true)?.value
    case .loading, .details, .preparing:
      return
    }
  }

  /// How long the activity's Snip keeps its intent open while paused. Most snips have their title well within it; one
  /// that doesn't leaves the card by its stale date (LiveActivityController).
  static let snipIntentWait = Duration.seconds(20)

  /// The activity's Snip. Two things differ from a tap in the app. iOS may have ended the app while it was paused: the
  /// activity outlives it and the relaunched player is empty, so the episode is loaded first, paused, and the tap is
  /// taken where the card says the episode stands. And while paused the intent waits for the snip to settle: iOS
  /// suspends the app again once the intent returns, which would leave the card on the snip's first step.
  private func snipFromActivity() async {
    LiveActivityController.log.notice("snip from the activity: player \(String(describing: self.engine.status), privacy: .public)")
    switch engine.status {
    case .ready:
      await snip()
    case .idle, .error:
      guard let shown = liveActivity.shown else {
        LiveActivityController.log.notice("snip from the activity: no activity to say which episode")
        return
      }
      await engine.open(shown.episodeID, autoplay: false)?.value
      guard engine.status == .ready, let loaded = engine.snipPoint() else {
        LiveActivityController.log.notice("snip from the activity: the episode did not load (\(String(describing: self.engine.status), privacy: .public))")
        return
      }
      // As after any resume, the three minutes before that place count as heard.
      await snip(at: (loaded.assetID, shown.positionMs, max(0, shown.positionMs - PlayerEngine.resumeAssumedHeardMs)))
    case .loading, .details, .preparing:
      return
    }
    guard !engine.playing, let card = snipCard else { return }
    let deadline = ContinuousClock.now + Self.snipIntentWait
    while ContinuousClock.now < deadline, snipCard === card, card.activityProgress.inProgress {
      try? await Task.sleep(for: .milliseconds(400))
    }
  }

  /// The app is in the foreground again: the activity is drawn afresh, and one the system or the owner ended (a swipe
  /// on the lock screen, the eight-hour limit) is started again while playing, which only the foreground may do. Until
  /// then the lock screen had no card, and so no Skip ad, however many ad breaks went by.
  func refreshLiveActivity() { liveActivity.update(engine) }

  // MARK: Snips

  /// A tap on Snip: the position and the start of the heard stretch containing it, saved first and sent at once.
  /// The server picks the span, renders the clip and writes the title; the card follows it. `at` names another place
  /// in the loaded recording (the Live Activity's, after a relaunch).
  func snip(at place: (assetID: ULID, anchorMs: Int, heardFromMs: Int)? = nil) async {
    // No server, no snips yet: the phone has no transcript to cut one from (docs/store-app-plan.md, step 3).
    guard hasServer else { return }
    guard let point = place ?? engine.snipPoint(), let episodeID = engine.episode?.id else { return }
    sounds.requested()
    liveActivity.snipStarted(SnipProgress(step: .choosing, anchorMs: point.anchorMs), engine: engine)
    snipCard?.stop()
    // Saved and shown first, then sent: a server that can't be reached may take a long while to say so.
    let episode = engine.episode
    let pending = await snips.add(
      assetID: point.assetID, episodeID: episodeID, anchorMs: point.anchorMs, heardFromMs: point.heardFromMs,
      episodeTitle: episode?.title, showTitle: episode?.showTitle,
      imageUrl: episode.flatMap { artwork(episodeImage: $0.imageUrl, feedID: $0.feedId) })
    let card = SnipCardModel(pending: pending, snip: nil)
    card.onChange = { [weak self] card in self?.snipCardChanged(card) }
    snipCard = card
    snipCardChanged(card)
    let sent = await snips.flush()
    // `.sent` (listenForDeliveredSnips) hands the card its snip. Not sent: it stays on the phone, and says so.
    if sent[pending.id] == nil, case .waiting = card.phase { card.held() }
    await refreshWaiting()
  }

  /// Re-read which taps are still on the phone.
  func refreshWaiting() async {
    waitingSnips = await snips.pending.filter { !cancelledTaps.contains($0.id) }
  }

  /// The owner's title, note or length for a tap that is still on the phone. Should the tap have just been sent, the
  /// edit is too late for it and is dropped: the snip it became is edited on its own page.
  func editWaiting(_ id: String, owner: CreateSnip.Owner) async {
    if let edited = await snips.edit(id, owner: owner), let card = snipCard, case .waiting(let shown) = card.phase, shown.id == id {
      card.edited(edited)
    }
    await refreshWaiting()
  }

  /// Drop a tap that is still on the phone.
  func deleteWaiting(_ id: String) async {
    if let card = snipCard, case .waiting(let shown) = card.phase, shown.id == id {
      cancelSnip(card)
    } else {
      cancelledTaps.insert(id)
      await snips.cancel(id)
    }
    await refreshWaiting()
  }

  /// The latest card's progress goes to the Live Activity; an older card's doesn't.
  private func snipCardChanged(_ card: SnipCardModel) {
    guard snipCard === card else { return }
    liveActivity.snipChanged(card.activityProgress, engine: engine)
  }

  /// The snip bar was closed, by its X or by itself a while after the title came in. The snip stays in the lists;
  /// the Live Activity goes back to the episode.
  func closeSnip(_ card: SnipCardModel) {
    card.stop()
    guard snipCard === card else { return }
    snipCard = nil
    liveActivity.snipEnded(engine: engine)
  }

  /// A link into the app. The only one is the Live Activity's, which renames a snip (SnipLink).
  func open(_ url: URL) {
    if let id = SnipLink.renamedSnip(in: url) { renameRequest = id }
  }

  /// Taps cancelled while they were on their way to the server; the snip each becomes is deleted when it arrives.
  private var cancelledTaps: Set<String> = []

  /// The card's X while the moment is still being chosen: the snip is dropped (offline) or deleted, so nothing is
  /// rendered or titled for it. After that the X only closes the card.
  func cancelSnip(_ card: SnipCardModel) {
    card.stop()
    if snipCard === card { snipCard = nil }
    let (api, snips, engine) = (self.api, self.snips, self.engine)
    liveActivity.snipEnded(engine: engine)
    switch card.phase {
    case .waiting(let pending):
      cancelledTaps.insert(pending.id)
      Task {
        await snips.cancel(pending.id)
        await refreshWaiting()
      }
    case .snip(let snip):
      // The snip count on the player's badge is re-read once the server has the delete.
      Task {
        try? await api.deleteSnip(snip.id)
        await engine.refreshEpisode()
      }
    }
  }


  /// A tap that waited offline reached the server: the card, if it is still showing that tap, follows the snip.
  private func listenForDeliveredSnips() {
    let snips = self.snips
    Task {
      await snips.onEvent { [weak self] event in
        guard case .sent(let pending, let snip) = event else { return }
        Task { @MainActor in
          guard let self else { return }
          if self.cancelledTaps.remove(pending.id) != nil {
            try? await self.api.deleteSnip(snip.id)
            return
          }
          self.sounds.saved()
          await self.refreshWaiting()
          guard let card = self.snipCard, case .waiting(let waiting) = card.phase, waiting.id == pending.id
          else { return }
          card.delivered(snip, api: self.api)
        }
      }
    }
  }

  // MARK: Wiring

  private static func connect(to server: URL)
    -> (tokens: TokenStore, api: APIClient, reporter: PlaybackReporter, engine: PlayerEngine, snips: SnipOutbox, downloads: DownloadStore, local: LocalBackend?)
  {
    let tokens = TokenStore(server: server)
    // The last lists read from this server, drawn at launch before it answers (SavedResponses).
    let saved = SavedResponses(folder: URL.cachesDirectory.appending(path: "lists/\(server.host() ?? "server")"))
    // With no server, the same requests are answered from a file on the phone.
    var fixtureTranscriber: (any Transcriber)?
    #if DEBUG
      fixtureTranscriber = UserDefaults.standard.string(forKey: "transcriptFixtures").map { FixtureTranscriber(folder: URL(filePath: $0)) }
    #endif
    let local = server == phoneServer
      ? try? LocalBackend(
        folder: URL.applicationSupportDirectory.appending(path: "library"), deviceName: UIDevice.current.name,
        transcriber: fixtureTranscriber)
      : nil
    let transport: any HTTPTransport = local.map { $0 as any HTTPTransport } ?? URLSession.shared
    let api = APIClient(baseURL: server, transport: transport, token: { tokens.load() }, saved: saved) {
      NotificationCenter.default.post(name: unauthorized, object: nil)
    }
    let outbox = URL.applicationSupportDirectory.appending(path: "playback-outbox.json")
    let reporter = PlaybackReporter(file: outbox) { id, report in _ = try await api.reportPlayback(assetID: id, report) }
    let engine = PlayerEngine(api: api)
    #if DEBUG
      // `-muteAudio 1`: scripted simulator checks stay silent. Here and not in a view, because a launch iOS makes for
      // a Live Activity button has no view, and its Play would otherwise sound.
      if UserDefaults.standard.bool(forKey: "muteAudio") { engine.player.isMuted = true }
    #endif
    // Downloads are per server: a recording's id means nothing on another.
    let downloads = DownloadStore(root: URL.applicationSupportDirectory.appending(path: "downloads/\(server.host() ?? "server")"), api: api)
    engine.downloads = downloads
    engine.pendingReport = { id in await reporter.pending(assetID: id) }
    // One at a time, in the order the engine made them, each stamped when it was made. A task per report gave no
    // order: a pause made a moment before the end could reach the reporter after "finished" and undo it.
    let (reports, queue) = AsyncStream.makeStream(of: (ULID, Int, Double, Bool, Bool, Date).self)
    Task {
      for await (id, position, speed, playing, finished, at) in reports {
        await reporter.report(assetID: id, positionMs: position, speed: speed, playing: playing, finished: finished, at: at)
      }
    }
    engine.onReport = { id, position, speed, playing, finished in
      queue.yield((id, position, speed, playing, finished, .now))
    }
    let snips = SnipOutbox(file: URL.applicationSupportDirectory.appending(path: "snip-outbox.json")) { body in
      try await api.createSnip(body)
    }
    return (tokens, api, reporter, engine, snips, downloads, local)
  }
}
