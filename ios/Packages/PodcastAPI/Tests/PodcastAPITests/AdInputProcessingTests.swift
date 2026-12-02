import Testing
@testable import PodcastAPI

struct AdInputProcessingTests {
  @Test func refreshContinuesAfterTranscriptUntilLaterAdInputsSettle() {
    #expect(Processing(audio: .ready, transcript: .running, text: .none, summary: .none).hasPendingAdInputs)
    #expect(Processing(audio: .ready, transcript: .ready, text: .running, summary: .none).hasPendingAdInputs)
    #expect(Processing(audio: .ready, transcript: .ready, text: .ready, summary: .queued).hasPendingAdInputs)
    #expect(!Processing(audio: .ready, transcript: .ready, text: .ready, summary: .ready).hasPendingAdInputs)
  }

  @Test func absentOrFailedInputsDoNotKeepPolling() {
    #expect(!Processing(audio: .ready, transcript: .failed, text: .none, summary: .deferred).hasPendingAdInputs)
  }
}
