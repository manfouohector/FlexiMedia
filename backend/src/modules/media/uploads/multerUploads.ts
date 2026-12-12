import multer from "multer";

const storage  = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, "upload/");
  },

  filename: (req, file, cb) => {
    cb(null, Date.now() + ".mp4");
  }
})

//  Instanciation de multer 
export const upload = multer({
  storage: storage,

  limits: {
    fileSize: 200 * 1024 * 1024, // 200 MB
    files: 1,
    parts: 5,
    fields: 2
  },

  fileFilter: (req, file, cb) => {
    const allowedTypes = ['video/mp4', 'video/avi', 'video/mov', 'video/mkv'];
    if(allowedTypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error("Le fichier est incompatible"));
    }
  }
})