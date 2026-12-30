import io
from pathlib import Path

import torch
from torch import nn
from torchvision import models, transforms
from PIL import Image, UnidentifiedImageError
from fastapi import FastAPI, File, Form, UploadFile, HTTPException
from fastapi.middleware.cors import CORSMiddleware

BASE_DIR = Path(__file__).resolve().parent
MODEL_DIR = BASE_DIR / "models"
DEVICE = torch.device("cuda" if torch.cuda.is_available() else "cpu")
IMAGE_SIZE = 224

app = FastAPI(
    title="Waste2Worth Image Processing API",
    description="Image-based quality classification for coffee grounds and pastries.",
    version="2.0"
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

models_by_task = {}
transforms_by_task = {}


def load_classifier(task: str, checkpoint_path: Path):
    if not checkpoint_path.exists():
        print(f"Model not found: {checkpoint_path}")
        return

    checkpoint = torch.load(checkpoint_path, map_location=DEVICE, weights_only=False)
    class_names = checkpoint["class_names"]
    model = models.mobilenet_v3_small(weights=None)
    in_features = model.classifier[-1].in_features
    model.classifier[-1] = nn.Linear(in_features, len(class_names))
    model.load_state_dict(checkpoint["state_dict"])
    model.to(DEVICE)
    model.eval()

    preprocess = transforms.Compose([
        transforms.Resize((checkpoint.get("image_size", IMAGE_SIZE),
                           checkpoint.get("image_size", IMAGE_SIZE))),
        transforms.ToTensor(),
        transforms.Normalize(
            checkpoint.get("mean", [0.485, 0.456, 0.406]),
            checkpoint.get("std", [0.229, 0.224, 0.225])
        ),
    ])

    models_by_task[task] = {"model": model, "classes": class_names}
    transforms_by_task[task] = preprocess
    print(f"Loaded {task} model with classes: {class_names}")


@app.on_event("startup")
def startup_event():
    load_classifier("coffee", MODEL_DIR / "coffee_model.pth")
    load_classifier("pastry", MODEL_DIR / "pastry_model.pth")


@app.get("/")
def home():
    return {
        "success": True,
        "message": "Waste2Worth Image Processing API is running.",
        "available_tasks": ["coffee", "pastry"],
        "loaded_models": list(models_by_task.keys()),
    }


@app.get("/health")
def health():
    return {
        "success": True,
        "device": str(DEVICE),
        "loaded_models": list(models_by_task.keys()),
        "model_status": {
            "coffee": "ready" if "coffee" in models_by_task else "not trained or model file missing",
            "pastry": "ready" if "pastry" in models_by_task else "not trained or model file missing",
        },
    }


@app.post("/predict")
async def predict_image(
    material_type: str = Form(..., description="Use 'coffee' or 'pastry'."),
    file: UploadFile = File(...)
):
    task = material_type.strip().lower()
    if task not in ("coffee", "pastry"):
        raise HTTPException(status_code=400, detail="material_type must be 'coffee' or 'pastry'.")

    if task not in models_by_task:
        raise HTTPException(
            status_code=503,
            detail=f"The {task} model is not available. Train it first and restart the API."
        )

    if file.content_type not in ("image/jpeg", "image/png", "image/webp", "image/jpg"):
        raise HTTPException(status_code=400, detail="Please upload a JPG, PNG, or WEBP image.")

    try:
        image_bytes = await file.read()
        if not image_bytes:
            raise HTTPException(status_code=400, detail="The uploaded image is empty.")

        image = Image.open(io.BytesIO(image_bytes)).convert("RGB")
        input_tensor = transforms_by_task[task](image).unsqueeze(0).to(DEVICE)

        with torch.no_grad():
            logits = models_by_task[task]["model"](input_tensor)
            probabilities = torch.softmax(logits, dim=1)[0]

        class_names = models_by_task[task]["classes"]
        scores = {
            name: round(float(probabilities[i].item()) * 100, 2)
            for i, name in enumerate(class_names)
        }
        predicted = class_names[int(torch.argmax(probabilities).item())]

        if task == "coffee":
            recommendations = {
                "good": "Coffee grounds appear suitable for the next processing step. Staff should verify the material.",
                "too_wet": "Coffee grounds appear too wet. Hold for staff review and appropriate handling.",
                "moldy": "Possible visible mold detected. Do not use; isolate and follow the disposal procedure.",
            }
        else:
            recommendations = {
                "good": "Pastry appears suitable for claiming, subject to staff and food-safety checks.",
                "stale": "Pastry appears stale and is not recommended for claiming. Staff should review.",
                "moldy": "Possible visible mold detected. Do not claim or distribute; follow the disposal procedure.",
            }

        return {
            "success": True,
            "filename": file.filename,
            "material_type": task,
            "prediction": predicted,
            "confidence": scores[predicted],
            "scores": scores,
            "recommendation": recommendations.get(predicted, "Please review this item manually."),
            "message": "Visual classification is decision support only. Staff must make the final quality and food-safety decision."
        }

    except UnidentifiedImageError:
        raise HTTPException(status_code=400, detail="Unable to read the uploaded image.")
    except HTTPException:
        raise
    except Exception as error:
        print(f"Prediction error: {error}")
        raise HTTPException(status_code=500, detail="Image analysis failed.")
