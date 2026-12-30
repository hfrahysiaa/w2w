"""
Train one Waste2Worth image classifier using MobileNetV3-Small transfer learning.

Run from the image_processing_api folder:
  python train.py --task coffee
  python train.py --task pastry

Optional:
  python train.py --task coffee --epochs 15 --batch-size 16
"""
import argparse
import json
import random
from pathlib import Path

import numpy as np
import torch
from torch import nn
from torch.utils.data import DataLoader, Subset, WeightedRandomSampler
from torchvision import datasets, transforms, models
from sklearn.model_selection import train_test_split
from sklearn.metrics import classification_report, confusion_matrix

ROOT = Path(__file__).resolve().parent
DATASET_DIRS = {
    "coffee": ROOT / "datasets" / "coffee_grounds",
    "pastry": ROOT / "datasets" / "pastry_condition",
}
MODEL_FILES = {
    "coffee": ROOT / "models" / "coffee_model.pth",
    "pastry": ROOT / "models" / "pastry_model.pth",
}
SEED = 42
IMAGE_SIZE = 224
MEAN = [0.485, 0.456, 0.406]
STD = [0.229, 0.224, 0.225]


def seed_everything(seed=SEED):
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(seed)


def stratified_indices(targets):
    indices = np.arange(len(targets))
    train_idx, temp_idx = train_test_split(
        indices, test_size=0.30, random_state=SEED, stratify=targets
    )
    temp_targets = [targets[i] for i in temp_idx]
    val_idx, test_idx = train_test_split(
        temp_idx, test_size=0.50, random_state=SEED, stratify=temp_targets
    )
    return train_idx.tolist(), val_idx.tolist(), test_idx.tolist()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--task", choices=["coffee", "pastry"], required=True)
    parser.add_argument("--epochs", type=int, default=12)
    parser.add_argument("--batch-size", type=int, default=16)
    parser.add_argument("--learning-rate", type=float, default=0.0003)
    args = parser.parse_args()

    seed_everything()
    data_dir = DATASET_DIRS[args.task]
    if not data_dir.exists():
        raise FileNotFoundError(f"Dataset folder not found: {data_dir}")

    train_tf = transforms.Compose([
        transforms.Resize((IMAGE_SIZE, IMAGE_SIZE)),
        transforms.RandomHorizontalFlip(),
        transforms.RandomRotation(12),
        transforms.ColorJitter(brightness=0.12, contrast=0.12, saturation=0.10),
        transforms.ToTensor(),
        transforms.Normalize(MEAN, STD),
    ])
    eval_tf = transforms.Compose([
        transforms.Resize((IMAGE_SIZE, IMAGE_SIZE)),
        transforms.ToTensor(),
        transforms.Normalize(MEAN, STD),
    ])

    base = datasets.ImageFolder(data_dir)
    class_names = base.classes
    targets = base.targets
    print(f"\nTask: {args.task}")
    print(f"Classes: {class_names}")
    print(f"Total images: {len(base)}")
    for idx, name in enumerate(class_names):
        print(f"  {name}: {targets.count(idx)}")

    train_idx, val_idx, test_idx = stratified_indices(targets)

    # Separate dataset instances ensure augmentation is applied only to training data.
    train_ds = Subset(datasets.ImageFolder(data_dir, transform=train_tf), train_idx)
    val_ds = Subset(datasets.ImageFolder(data_dir, transform=eval_tf), val_idx)
    test_ds = Subset(datasets.ImageFolder(data_dir, transform=eval_tf), test_idx)

    train_labels = [targets[i] for i in train_idx]
    counts = np.bincount(train_labels, minlength=len(class_names))
    class_weights = 1.0 / np.maximum(counts, 1)
    sample_weights = [float(class_weights[label]) for label in train_labels]
    sampler = WeightedRandomSampler(
        weights=sample_weights, num_samples=len(sample_weights), replacement=True
    )

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print(f"Device: {device}")
    print("Loading pretrained MobileNetV3-Small weights (first run may download weights)...")

    weights = models.MobileNet_V3_Small_Weights.DEFAULT
    model = models.mobilenet_v3_small(weights=weights)
    in_features = model.classifier[-1].in_features
    model.classifier[-1] = nn.Linear(in_features, len(class_names))
    model.to(device)

    criterion = nn.CrossEntropyLoss()
    optimizer = torch.optim.AdamW(model.parameters(), lr=args.learning_rate, weight_decay=1e-4)
    scheduler = torch.optim.lr_scheduler.ReduceLROnPlateau(
        optimizer, mode="min", factor=0.5, patience=2
    )

    train_loader = DataLoader(
        train_ds, batch_size=args.batch_size, sampler=sampler, num_workers=0
    )
    val_loader = DataLoader(val_ds, batch_size=args.batch_size, shuffle=False, num_workers=0)
    test_loader = DataLoader(test_ds, batch_size=args.batch_size, shuffle=False, num_workers=0)

    best_val_loss = float("inf")
    best_state = None

    for epoch in range(args.epochs):
        model.train()
        running_loss, correct, total = 0.0, 0, 0
        for images, labels in train_loader:
            images, labels = images.to(device), labels.to(device)
            optimizer.zero_grad()
            outputs = model(images)
            loss = criterion(outputs, labels)
            loss.backward()
            optimizer.step()
            running_loss += loss.item() * labels.size(0)
            correct += (outputs.argmax(1) == labels).sum().item()
            total += labels.size(0)

        train_loss = running_loss / max(total, 1)
        train_acc = correct / max(total, 1)

        model.eval()
        val_loss_sum, val_correct, val_total = 0.0, 0, 0
        with torch.no_grad():
            for images, labels in val_loader:
                images, labels = images.to(device), labels.to(device)
                outputs = model(images)
                loss = criterion(outputs, labels)
                val_loss_sum += loss.item() * labels.size(0)
                val_correct += (outputs.argmax(1) == labels).sum().item()
                val_total += labels.size(0)

        val_loss = val_loss_sum / max(val_total, 1)
        val_acc = val_correct / max(val_total, 1)
        scheduler.step(val_loss)

        print(
            f"Epoch {epoch + 1:02d}/{args.epochs} | "
            f"train loss {train_loss:.4f} acc {train_acc:.3f} | "
            f"val loss {val_loss:.4f} acc {val_acc:.3f}"
        )

        if val_loss < best_val_loss:
            best_val_loss = val_loss
            best_state = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}

    if best_state is None:
        raise RuntimeError("Training did not produce a model checkpoint.")

    model.load_state_dict(best_state)
    model.eval()

    all_true, all_pred = [], []
    with torch.no_grad():
        for images, labels in test_loader:
            outputs = model(images.to(device))
            predictions = outputs.argmax(1).cpu().tolist()
            all_pred.extend(predictions)
            all_true.extend(labels.tolist())

    print("\nHeld-out test results:")
    print(classification_report(
        all_true, all_pred, labels=list(range(len(class_names))),
        target_names=class_names, zero_division=0
    ))
    print("Confusion matrix (rows=true, columns=predicted):")
    print(confusion_matrix(all_true, all_pred, labels=list(range(len(class_names)))))

    model_path = MODEL_FILES[args.task]
    model_path.parent.mkdir(parents=True, exist_ok=True)
    torch.save({
        "architecture": "mobilenet_v3_small",
        "task": args.task,
        "class_names": class_names,
        "state_dict": best_state,
        "image_size": IMAGE_SIZE,
        "mean": MEAN,
        "std": STD,
    }, model_path)
    print(f"\nSaved model: {model_path}")
    print("Keep the printed held-out test results for your project evaluation.")


if __name__ == "__main__":
    main()
