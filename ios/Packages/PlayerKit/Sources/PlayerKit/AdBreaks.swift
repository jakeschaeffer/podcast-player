// A port of web/src/lib/adBreaks.ts (when "Skip ad" shows), and the native app's own setting to skip ads by itself.
import Foundation
import PodcastAPI

public enum AdSkip {
  /// Leave two seconds of lead-in before the content resumes. Do not offer another skip in that lead-in.
  public static let tailMs = 2_000

  public static func landingMs(for ad: AdBreak) -> Int { max(0, ad.endMs - tailMs) }
  /// How long "Undo skip" stays after a break was skipped on its own.
  public static let undoSeconds = 10
  /// The setting (UserDefaults, a Bool): skip each ad break as playback reaches it. Off by default.
  public static let automaticKey = "player.autoSkipAds"

  /// The suspected ad break playing at `positionMs`, if any: the one "Skip ad" would leave.
  public static func breakAt(_ breaks: [AdBreak]?, positionMs: Int) -> AdBreak? {
    breaks?.first { positionMs >= $0.startMs && positionMs < landingMs(for: $0) }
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

  /// Seek past the ad break playing now (the Skip ad button).
  public func skipAd() {
    if let b = currentAdBreak { seek(to: AdSkip.landingMs(for: b)) }
  }

  /// Go back to the start of the break just skipped on its own; it then plays, as one the listener chose.
  public func undoAdSkip() {
    if let b = skippedAd { seek(to: b.startMs) }
  }
}
