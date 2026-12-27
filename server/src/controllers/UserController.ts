import { Request, Response, Router } from 'express';
import { Not } from 'typeorm';
import { AuthService } from '../services/AuthService';
import { AppDataSource } from '../index';
import { User } from '../entities/User';
import { MailService } from '../services/MailService';
import { authMiddleware, adminMiddleware } from '../middlewares/authMiddleware';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';

const router = Router();
const authService = new AuthService();
const mailService = new MailService();
const getUserRepository = () => AppDataSource.getRepository(User);

// Rutas públicas
router.post('/register', async (req: Request, res: Response) => {
  try {
    const user = await authService.register(req.body);
    // @ts-ignore
    delete user.password;
    res.status(201).json(user);
  } catch (error: any) {
    res.status(400).json({ message: error.message });
  }
});

router.post('/login', async (req: Request, res: Response) => {
  try {
    const { mailOrNickname, password } = req.body;
    const result = await authService.login(mailOrNickname, password);
    // @ts-ignore
    delete result.user.password;
    res.json(result);
  } catch (error: any) {
    res.status(401).json({ message: error.message });
  }
});

// Rutas protegidas - cualquier usuario autenticado
router.get('/', authMiddleware, async (req: Request, res: Response) => {
  try {
    const users = await getUserRepository().find();
    res.json(users || []);
  } catch (error: any) {
    console.error('Error al obtener usuarios:', error);
    res.json([]);
  }
});

// Rutas protegidas - solo admin
router.put('/:id', authMiddleware, adminMiddleware, async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string;
    const userRepo = getUserRepository();

    const existingUser = await userRepo.findOneBy({ id });
    if (!existingUser) {
      return res.status(404).json({ message: 'Usuario no encontrado' });
    }

    const { nombre, apellido, mail, nickname, tipo, active } = req.body;
    const updateData: Partial<User> = {};

    if (nombre !== undefined) updateData.nombre = nombre;
    if (apellido !== undefined) updateData.apellido = apellido;
    if (nickname !== undefined) updateData.nickname = nickname;
    if (tipo !== undefined) updateData.tipo = tipo;
    if (active !== undefined) updateData.active = active;

    if (mail !== undefined) {
      if (typeof mail !== 'string') {
        return res.status(400).json({ message: 'El email ingresado no es válido' });
      }
      const normalizedMail = mail.trim().toLowerCase();
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!normalizedMail || !emailRegex.test(normalizedMail)) {
        return res.status(400).json({ message: 'El email ingresado no es válido' });
      }

      const duplicateMail = await userRepo.findOne({
        where: { mail: normalizedMail, id: Not(id) }
      });
      if (duplicateMail) {
        return res.status(400).json({ message: 'Ya existe un usuario registrado con ese email' });
      }

      updateData.mail = normalizedMail;
    }

    if (Object.keys(updateData).length > 0) {
      await userRepo.update(id, updateData);
    }

    const updatedUser = await userRepo.findOneBy({ id });
    if (updatedUser) {
      // @ts-ignore
      delete updatedUser.password;
    }
    res.json(updatedUser);
  } catch (error: any) {
    if (error?.code === '23505') {
      return res.status(400).json({ message: 'El email o nickname ya está en uso' });
    }
    res.status(400).json({ message: error.message });
  }
});

router.delete('/:id', authMiddleware, adminMiddleware, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    
    const predictionRepo = AppDataSource.getRepository('Prediction');
    const detailRepo = AppDataSource.getRepository('PredictionDetail');
    const standingRepo = AppDataSource.getRepository('Standing');
    
    const user = await getUserRepository().findOne({
      where: { id: id as string },
      relations: ['tournaments']
    });

    if (!user) {
      return res.status(404).json({ message: 'Usuario no encontrado' });
    }

    user.tournaments = [];
    await getUserRepository().save(user);

    await standingRepo.delete({ user: { id: id as string } });

    const userPredictions = await predictionRepo.find({ where: { user: { id: id as string } } });
    if (userPredictions.length > 0) {
      const predictionIds = userPredictions.map((p: any) => p.id);
      
      await detailRepo.createQueryBuilder()
        .delete()
        .where("predictionId IN (:...ids)", { ids: predictionIds })
        .execute();
      
      await predictionRepo.createQueryBuilder()
        .delete()
        .where("id IN (:...ids)", { ids: predictionIds })
        .execute();
    }

    await getUserRepository().delete(id);
    
    res.json({ message: 'Usuario y todo su historial eliminados correctamente' });
  } catch (error: any) {
    console.error('Error borrando usuario:', error);
    res.status(500).json({ message: error.message });
  }
});

// Solicitar recuperación de contraseña
router.post('/forgot-password', async (req: Request, res: Response) => {
  try {
    let { email } = req.body;
    if (!email) return res.status(400).json({ message: 'El email es requerido' });

    email = email.trim().toLowerCase();
    const user = await getUserRepository().findOneBy({ mail: email });

    // Siempre responder OK para no revelar si el email existe
    if (!user) {
      return res.json({ message: 'Si el email existe, recibirás un link de recuperación.' });
    }

    // Generar token seguro
    const token = crypto.randomBytes(32).toString('hex');
    const expiry = new Date(Date.now() + 30 * 60 * 1000); // 30 minutos

    user.resetToken = token;
    user.resetTokenExpiry = expiry;
    await getUserRepository().save(user);

    // Enviar email en segundo plano (sin esperar)
    mailService.sendPasswordResetEmail(user, token).catch(err => {
      console.error('Error al enviar email de recuperación:', err);
    });

    res.json({ message: 'Si el email existe, recibirás un link de recuperación.' });
  } catch (error: any) {
    console.error('Error en forgot-password:', error);
    res.status(500).json({ message: 'Error al procesar la solicitud' });
  }
});

// Restablecer la contraseña con el token
router.post('/reset-password', async (req: Request, res: Response) => {
  try {
    const { token, newPassword } = req.body;
    if (!token || !newPassword) {
      return res.status(400).json({ message: 'Token y nueva contraseña son requeridos' });
    }

    const user = await getUserRepository().findOneBy({ resetToken: token });

    if (!user) {
      return res.status(400).json({ message: 'El link de recuperación no es válido.' });
    }

    if (!user.resetTokenExpiry || new Date() > user.resetTokenExpiry) {
      return res.status(400).json({ message: 'El link ha expirado. Solicita uno nuevo.' });
    }

    // Actualizar contraseña y limpiar el token
    user.password = await bcrypt.hash(newPassword, 10);
    user.resetToken = null as any;
    user.resetTokenExpiry = null as any;
    await getUserRepository().save(user);

    res.json({ message: 'Contraseña restablecida correctamente. Ya podés iniciar sesión.' });
  } catch (error: any) {
    console.error('Error en reset-password:', error);
    res.status(500).json({ message: 'Error al restablecer la contraseña' });
  }
});

export default router;
