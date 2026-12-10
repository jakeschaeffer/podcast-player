// A port of web/src/lib/adBreaks.ts (when "Skip ad" shows), and the native app's own setting to skip ads by itself.
import Foundation
import PodcastAPI

public enum AdSkip {
  /// A skip lands this long before the break's end, which sits just before the first word after it: the listener
  /// hears the last moments of the ad and then the show's first word, and so knows nothing of the show was skipped.
  public static let leadInMs = 3_000
  /// No skip is offered in the last moments before the point a skip lands: by the time the button could be pressed,
  /// playback is there.
  public static let tailMs = 1_500
  /// How long "Undo skip" stays after a break was skipped on its own.
  public static let undoSeconds = 10
  /// The setting (UserDefaults, a Bool): skip each ad break as playback reaches it. Off by default.
  public static let automaticKey = "player.autoSkipAds"

  /// Where skipping a break lands: `leadInMs` before its end, never before its start.
  public static func target(_ b: AdBreak) -> Int { max(b.startMs, b.endMs - leadInMs) }

  /// The suspected ad break playing at `positionMs`, if any: the one "Skip ad" would leave. Past the point a skip
  /// lands (less the tail) there is nothing left to skip, so a skip never offers the same break again.
  public static func breakAt(_ breaks: [AdBreak]?, positionMs: Int) -> AdBreak? {
    breaks?.first { positionMs >= $0.startMs && positionMs < target($0) - tailMs }
  }

  /// With ads skipped automatically, the break to leave now: the one playing, unless the listener went into it
  /// themselves (`chosen`: a scrub, a skip back or Undo skip landed in it), or it is the one just left (`skipped`),
  /// so a late tick from before the jump can't skip it twice. Breaks reached by playing are skipped, wherever playing
  /// started: from an episode's start into its opening ads, or from a resume point in the middle of one.
  public static func automatic(
    _ breaks: [AdBreak]?, positionMs: Int, playing: Bool, chosen: AdBreak?, skipped: AdBreak?
  ) -> AdBreak? {
    guard playing, let b = breakAt(breaks, positionMs: positionMs), b != chosen, b != skipped else { return nil }
    return b
  }
}

extension PlayerEngine {
  /// The ad break playing now, while the recording is ready; nil otherwise.
  public var currentAdBreak: AdBreak? {
    status == .ready ? AdSkip.breakAt(episode?.adBreaks, positionMs: positionMs) : nil
  }

  /// The owner's setting: each ad break is skipped as playback reaches it, with a sound (`onAdSkipped`).
  public var skipsAdsAutomatically: Bool { UserDefaults.standard.bool(forKey: AdSkip.automaticKey) }

  /// Leave the ad break playing now (the Skip ad button), landing just before its end (`AdSkip.target`).
  public func skipAd() {
    if let b = currentAdBreak { seek(to: AdSkip.target(b)) }
  }

  /// Go back to the start of the break just skipped on its own; it then plays, as one the listener chose.
  public func undoAdSkip() {
    if let b = skippedAd { seek(to: b.startMs) }
  }
}
