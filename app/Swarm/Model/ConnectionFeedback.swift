import AgentixCore
import Foundation
import SwiftUI

enum ConnectionFailure {
    case authentication, offline

    init?(_ error: Error) {
        if case APIError.status(let code, _) = error, code == 401 || code == 403 {
            self = .authentication
        } else if (error as? URLError)?.code == .notConnectedToInternet {
            self = .offline
        } else {
            return nil
        }
    }
}

enum UserFacingError {
    static func describe(_ error: Error) -> String {
        switch ConnectionFailure(error) {
        case .offline: return "You’re offline. Check your connection.".localized
        case .authentication: return "Check your Hub credentials in Settings.".localized
        case nil: break
        }
        if let network = error as? URLError {
            switch network.code {
            case .timedOut: return "The Hub took too long to respond.".localized
            case .cannotConnectToHost, .cannotFindHost, .networkConnectionLost:
                return "Couldn’t reach the Hub. Check the address or try again.".localized
            default: break
            }
        }
        if case APIError.status(let code, _) = error {
            switch code {
            case 409: return "Updated elsewhere. Check the latest version.".localized
            case 502, 503, 504: return "Hub temporarily unavailable. Try again later.".localized
            default: break
            }
        }
        return error.localizedDescription
    }
}

extension AppModel {
    var otherRouteTitle: String? {
        guard !endpoints.alternate.isEmpty else { return nil }
        return endpoints.route == .primary ? "Alternate".localized : "Primary".localized
    }

    func switchRoute() {
        guard otherRouteTitle != nil else { return }
        let route: HubEndpoints.Route = endpoints.route == .primary ? .alternate : .primary
        configureHub(HubEndpoints(primary: endpoints.primary, alternate: endpoints.alternate, route: route), token: token)
    }

    func handleConnectionAction(_ action: String, settings: SettingsOpener) {
        guard connectionTrouble else { return }
        switch action {
        case "retryConnection": restart()
        case "switchRoute": switchRoute()
        case "openSettings":
            requestedSettingsPane = .network
            openSettings(settings)
        default: break
        }
    }
}

struct ConnectionMenu: View {
    @Environment(AppModel.self) private var model
    @Environment(\.settingsOpener) private var settings
    var body: some View {
        if model.connectionTrouble {
            Menu {
                Button("Retry") { model.restart() }
                if let route = model.otherRouteTitle {
                    Button("Switch to \(route)") { model.switchRoute() }
                }
                Button("Network Settings…") { model.handleConnectionAction("openSettings", settings: settings) }
            } label: {
                Label("Connection Options", systemImage: "icloud.slash")
                    .labelStyle(.iconOnly)
            }
            .help((model.connectionNotice.isEmpty ? "Connection Options" : model.connectionNotice).localized)
        }
    }
}
