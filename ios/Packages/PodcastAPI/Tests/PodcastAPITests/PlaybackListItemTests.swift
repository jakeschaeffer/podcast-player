import Foundation
import PodcastAPI
import Testing

struct PlaybackListItemTests {
  @Test func cardUsesLoadedEpisodeAndLivePositionInsteadOfSavedResume() throws {
    let decoder = JSONDecoder()
    let loaded = try decoder.decode(EpisodeDetail.self, from: Data("""
      {"id":"loaded","feedId":"feed","showTitle":"Playing show","title":"Playing episode",
       "durationMs":90000,"hasSummary":false,"mediaKind":"audio","video":{"status":"none"},
       "processing":{"audio":"ready","transcript":"none","text":"none","summary":"none"},
       "resume":{"positionMs":12000,"speed":1,"finished":false,"updatedAt":10},"snipCount":0}
      """.utf8))
    let card = loaded.listItemForPlayback(positionMs: 42000, durationMs: 100000, speed: 1.25, finished: false)
    #expect(card.id == loaded.id)
    #expect(card.title == loaded.title)
    #expect(card.showTitle == loaded.showTitle)
    #expect(card.resume?.positionMs == 42000)
    #expect(card.durationMs == 100000)
    let finished = loaded.listItemForPlayback(positionMs: 100000, durationMs: 100000, speed: 1, finished: true)
    #expect(finished.resume?.finished == true)
  }
}
