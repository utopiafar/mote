import SwiftUI
import UIKit
import MoteCentral

final class ShareViewController: UIViewController {
    private let model = ShareModel()
    private var latestContentHeight: CGFloat = 335

    private func resolvedSheetWidth(containerWidth: CGFloat? = nil) -> CGFloat {
        let candidate = containerWidth ?? view.window?.bounds.width ?? view.bounds.width
        let resolved = candidate > 0 ? candidate : 393
        return min(resolved, 560)
    }

    private func updatePreferredContentSize(containerWidth: CGFloat? = nil, height: CGFloat? = nil) {
        if let height {
            latestContentHeight = height
        }
        let targetWidth = resolvedSheetWidth(containerWidth: containerWidth)
        let targetHeight = latestContentHeight
        guard abs(preferredContentSize.width - targetWidth) > 0.5
            || abs(preferredContentSize.height - targetHeight) > 0.5 else { return }
        preferredContentSize = CGSize(width: targetWidth, height: targetHeight)
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .clear
        preferredContentSize = CGSize(width: resolvedSheetWidth(), height: latestContentHeight)
        model.onFinish = { [weak self] in
            self?.extensionContext?.completeRequest(returningItems: [], completionHandler: nil)
        }
        let flow = ShareFlowView(model: model, onCancel: { [weak self] in
            self?.extensionContext?.completeRequest(returningItems: [], completionHandler: nil)
        }, onHeight: { [weak self] height in
            guard let self else { return }
            DispatchQueue.main.async {
                self.updatePreferredContentSize(height: height)
            }
        })
        let host = UIHostingController(rootView: flow)
        host.view.backgroundColor = .clear
        addChild(host)
        host.view.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            host.view.topAnchor.constraint(equalTo: view.topAnchor),
            host.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
        host.didMove(toParent: self)

        let items = extensionContext?.inputItems as? [NSExtensionItem] ?? []
        let providers = items.flatMap { $0.attachments ?? [] }
        let contentText = items.compactMap { $0.attributedContentText?.string }.first { !$0.isEmpty }
        Task { await model.load(providers: providers, contentText: contentText) }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        updatePreferredContentSize()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        updatePreferredContentSize()
    }

    override func viewWillTransition(to size: CGSize, with coordinator: any UIViewControllerTransitionCoordinator) {
        super.viewWillTransition(to: size, with: coordinator)
        coordinator.animate(alongsideTransition: { [weak self] _ in
            self?.updatePreferredContentSize(containerWidth: size.width)
        }, completion: { [weak self] _ in
            self?.updatePreferredContentSize()
        })
    }
}
